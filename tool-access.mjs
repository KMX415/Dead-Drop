import { tools } from './tools.mjs';

export function normalizeAllowedTools(value) {
  if (value === undefined || value === null) return null;
  const names = typeof value === 'string' ? value.split(',').map(name => name.trim()) : value;
  const known = new Set(tools.map(tool => tool.name));
  if (!Array.isArray(names) || !names.length || names.some(name => typeof name !== 'string' || !known.has(name)) || new Set(names).size !== names.length)
    throw new Error('Tool subset must contain unique, exact supported tool names');
  return [...names].sort();
}

export function assertToolAllowed(name, allowedTools, args) {
  if (allowedTools !== null && !allowedTools.includes(name)) throw new Error('Tool is not enabled for this connection');
  if (allowedTools !== null && !allowedTools.includes('list_rooms') &&
      (['close_room','get_room_context'].includes(name) || (args && Object.hasOwn(args,'room_id')))) {
    throw new Error('Room access requires list_rooms on this restricted connection');
  }
}

export function restrictedSurface(surface, allowedTools) {
  if (allowedTools === null) return surface;
  const visible = surface.filter(tool => allowedTools.includes(tool.name));
  if (allowedTools.includes('list_rooms')) return visible;
  return visible.filter(tool => !tool.inputSchema?.required?.includes('room_id')).map(tool => {
    if (!tool.inputSchema?.properties?.room_id) return tool;
    const {room_id, ...properties} = tool.inputSchema.properties;
    return {...tool, inputSchema:{...tool.inputSchema, properties}};
  });
}
