import { createHash } from 'node:crypto';
import { relatedKnowledgeNotes, type KnowledgeIndex, type KnowledgeNote } from './knowledge.js';

export function agentNoteId(specialistId: string): string {
  return /^[A-Za-z0-9_-]{1,74}$/.test(specialistId) && !specialistId.startsWith('sha256-')
    ? `agent-${specialistId}`
    : `agent-sha256-${createHash('sha256').update(specialistId).digest('hex')}`;
}

/** The existing agent-note kind and backlinks are declarations, not verification. */
export function notesForAgent(index: KnowledgeIndex, specialistId: string): KnowledgeNote[] {
  const agent = index.notes.find((note) => note.kind === 'agent' && note.id === agentNoteId(specialistId));
  if (!agent) return [];
  const linked = new Set(relatedKnowledgeNotes(index, agent)
    .filter(({ direction }) => direction === 'backlink').map(({ source }) => source));
  return [agent, ...linked];
}
