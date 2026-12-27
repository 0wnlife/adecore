import type { ChatThinkingItem, ChatToolItem } from '@adecore/agent-contracts';
import { ErrorBoundary } from '@adecore/ui';
import { useTranslation } from 'react-i18next';
import { useChatHost, type ToolLook, type ToolRunCard, type ToolRunStep } from '../../../host/host';
import { useChatScope } from '../../../scope';
import { matchToolLook } from '../../logic/tool-looks';

function stepOf(item: ChatToolItem | ChatThinkingItem, looks: readonly ToolLook[] | undefined): ToolRunStep | null {
    if (item.kind === 'thinking') {
        return { kind: 'thought', id: item.id, text: item.text, createdAt: item.createdAt };
    }

    const call = matchToolLook(item, looks)?.call;

    return call === undefined
        ? null
        : { kind: 'call', id: item.id, tool: call.tool, input: call.input, state: item.state, output: call.output, createdAt: item.createdAt };
}

/* A run of calls as the host's own card, behind a boundary, so a card that throws leaves the thread standing. */
export function WorkCardRow({
    chatId,
    card,
    items,
    latest,
    expanded,
    onToggle
}: {
    chatId: string;
    card: ToolRunCard;
    items: ReadonlyArray<ChatToolItem | ChatThinkingItem>;
    latest: boolean;
    expanded: boolean;
    onToggle(): void;
}) {
    const { t } = useTranslation('agent-chat');
    const { id: scopeId } = useChatScope();
    const { toolLooks } = useChatHost();
    const steps = items.map((item) => stepOf(item, toolLooks)).filter((step) => step !== null);
    const { Card } = card;

    return (
        <ErrorBoundary label={t('timeline.cardFailed')} resetKeys={[items]} compact className="relative rounded-lg">
            <Card scopeId={scopeId} chatId={chatId} steps={steps} latest={latest} expanded={expanded} onToggle={onToggle} />
        </ErrorBoundary>
    );
}
