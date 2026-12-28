import { isRecord } from '@adecore/utils/record';
import type { ChatThreadItem } from '../../chat-sink';

/* What was asked, which the call and the question it put both hold; neither names the other. */
function askedKey(turnId: string | null, questions: readonly unknown[]): string {
    return JSON.stringify([turnId, ...questions.map((asked) => (isRecord(asked) && typeof asked.question === 'string' ? asked.question : ''))]);
}

/*
 * The calls that put a question to the person, by item id, where that question stands in the thread itself. The
 * question says everything the call does, so the thread draws no line for it and counts no step. A call that failed
 * before it asked anything keeps its line.
 */
export function questionCallsOf(items: readonly ChatThreadItem[]): ReadonlySet<string> {
    const asked = new Set(items.flatMap((item) => (item.kind === 'question' ? [askedKey(item.turnId, item.questions)] : [])));

    return new Set(
        items.flatMap((item) => {
            const questions = item.kind === 'tool' && item.name === 'AskUserQuestion' && isRecord(item.input) ? item.input.questions : undefined;

            return Array.isArray(questions) && asked.has(askedKey(item.turnId, questions.filter(isRecord))) ? [item.id] : [];
        })
    );
}
