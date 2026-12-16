import { roomStore } from './rooms.mjs';
import { Mailbox } from './mailbox.mjs';

const text = {type:'string', minLength:1};
const actor = {agent_id:text};
const roomId = {...text, description:'Exact room ID. Omitting it selects the original mailbox.'};
const request = {...text,maxLength:120};
const details = {...text,maxLength:2000};
const page = {after:{type:'integer', minimum:0}, limit:{type:'integer', minimum:1, maximum:100}};
function tool(name, description, properties, required, readOnlyHint = false) {
  return {name, description, inputSchema:{type:'object',properties:{...actor,...properties},
    required:['agent_id',...required], additionalProperties:false},
    annotations:{readOnlyHint,destructiveHint:false,openWorldHint:true}};
}

export const roomTools = [
  tool('create_room','Start an independent workstream with exact worker IDs. Membership never grants project access or enables a provider.',
    {title:{...text,maxLength:200},objective:details,completion:details,
      participant_ids:{type:'array',items:text,minItems:1,maxItems:20,uniqueItems:true},request_id:request},
    ['title','objective','completion','participant_ids','request_id']),
  tool('list_rooms','List rooms for your exact identity. Check the revision before closing a room.',
    {status:{type:'string',enum:['open','closed']},...page},[],true),
  tool('get_room_context','Recover one room after a restart. Read recent direct exchanges, work, reviews, lessons and next steps. Revalidate before acting.',
    {room_id:roomId,...page,limit:{...page.limit,maximum:25}},['room_id'],true),
  tool('close_room','Creator closes a finished room at its observed revision. Preserve the history for inspection.',
    {room_id:roomId,expected_revision:{type:'integer',minimum:1},summary:details,request_id:request},
    ['room_id','expected_revision','summary','request_id']),
];
export const roomMethods = {create_room:'createRoom', list_rooms:'listRooms', get_room_context:'getRoomContext', close_room:'closeRoom'};

// Only operations with fully room-local effects may use the room store. Claims,
// identity, permissions and profile changes still belong to the whole mailbox.
const supported = new Set([
  'list_contacts','recommend_agents','route_task',
  'check_inbox', 'send_message', 'acknowledge_message', 'delivery_status', 'next_actions',
  'create_task','list_tasks','get_task','check_task','update_task','get_task_lessons','decide_task_lesson',
  'get_recovery','save_checkpoint','start_review_cycle','get_review_cycle','advance_review_cycle',
  'create_handoff','get_handoff','list_handoffs','record_handoff_verification',
]);

export function withRoomOption(definition) {
  if (!supported.has(definition.name)) return definition;
  const schema = definition.inputSchema;
  return {...definition,inputSchema:{...schema,properties:{...schema.properties,room_id:roomId}}};
}

export function roomTarget(mailbox, name, args) {
  if (!Object.hasOwn(args,'room_id') || name === 'close_room') return mailbox;
  if (!supported.has(name) && name !== 'get_room_context') throw new Error('Unsupported room operation');
  const store = roomStore(mailbox.store, {roomId:args.room_id, agentId:args.agent_id, login:mailbox.login, now:mailbox.now,
    lessonIds:name==='create_task' ? args.lesson_ids : undefined});
  return new Mailbox(store, mailbox.login, mailbox.now, mailbox.readPolicy, mailbox.readRecoveryAuthorizations, mailbox.readContacts);
}

export function scopedNextActions(result, roomId) {
  return {...result, roomId, actions:result.actions.map(entry => {
    if (!supported.has(entry.inspect.tool)) return entry;
    return {...entry, inspect:{...entry.inspect,args:{...entry.inspect.args,room_id:roomId}}};
  })};
}
