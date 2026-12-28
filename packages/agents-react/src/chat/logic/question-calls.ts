import type { ChatThreadItem } from '../../chat-sink';

/*
 * The calls that put a question to the person, by item id, in the turns where that question stands in the thread
 * itself. The question says everything the call does, so the thread draws no line for it and counts no step.
 */
export function questionCallsOf(items: readonly ChatThreadItem[]): ReadonlySet<string> {
    const asked = new Set(items.flatMap((item) => (item.kind === 'question' ? [item.turnId] : [])));

    return new Set(items.flatMap((item) => (item.kind === 'tool' && item.name === 'AskUserQuestion' && asked.has(item.turnId) ? [item.id] : [])));
}
