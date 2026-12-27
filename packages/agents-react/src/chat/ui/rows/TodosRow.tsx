import { Icon } from '@adecore/ui';
import clsx from 'clsx';
import { ChevronRight, Circle, CircleCheck, CirclePause, ListTodo, LoaderCircle, type LucideIcon } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { TodoItem } from '../../../host/timeline-row';
import { shortTodos } from '../../logic/todos';

type Mark = TodoItem['state'] | 'paused';

const MARKS: Record<Mark, { icon: LucideIcon; tone: string }> = {
    open: { icon: Circle, tone: 'text-text-faint' },
    active: { icon: LoaderCircle, tone: 'animate-spin text-accent' },
    // A still ring would read as work, so a turn that stopped halfway shows a pause.
    paused: { icon: CirclePause, tone: 'text-text-muted' },
    done: { icon: CircleCheck, tone: 'text-positive' }
};

function TodoLine({ todo, running }: { todo: TodoItem; running: boolean }) {
    const { t } = useTranslation('agent-chat');
    const mark: Mark = todo.state === 'active' && !running ? 'paused' : todo.state;
    const { icon, tone } = MARKS[mark];

    return (
        <li className="relative flex gap-2 px-3 py-1 text-sm">
            <span className="flex h-lh shrink-0 items-center">
                <Icon icon={icon} size={14} className={tone} />
                <span className="sr-only">{t(`rows.todos.state.${mark}`)}</span>
            </span>
            <span className={clsx('min-w-0 wrap-anywhere select-text', todo.state === 'done' ? 'text-text-muted' : 'text-text')}>{todo.text}</span>
        </li>
    );
}

function FoldLine({ children, onOpen }: { children: ReactNode; onOpen(): void }) {
    return (
        <li>
            <button className="flex w-full gap-2 px-3 py-1 text-left text-sm text-text-muted tabular-nums hover:bg-surface-hover" onClick={onOpen}>
                <span className="flex h-lh shrink-0 items-center">
                    <Icon icon={ChevronRight} size={14} />
                </span>
                {children}
            </button>
        </li>
    );
}

function TodoLines({ todos, running }: { todos: readonly TodoItem[]; running: boolean }) {
    const { t } = useTranslation('agent-chat');
    const [whole, setWhole] = useState(false);
    const short = whole ? null : shortTodos(todos);
    const open = (): void => setWhole(true);

    return (
        <ul className="border-t border-border py-1">
            {short !== null && short.done > 0 && <FoldLine onOpen={open}>{t('rows.todos.done', { count: short.done })}</FoldLine>}
            {(short?.shown ?? todos).map((todo, index) => (
                <TodoLine key={index} todo={todo} running={running} />
            ))}
            {short !== null && short.more > 0 && <FoldLine onOpen={open}>{t('rows.todos.more', { count: short.more })}</FoldLine>}
        </ul>
    );
}

interface TodosRowProps {
    todos: readonly TodoItem[];
    /* Whether the turn still runs, so the step the agent is on spins. */
    running: boolean;
    expanded: boolean;
    onToggle(): void;
}

/* The to-do list the agent keeps for itself during a turn, as a card that follows every change. */
export function TodosRow({ todos, running, expanded, onToggle }: TodosRowProps) {
    const { t } = useTranslation('agent-chat');
    const done = todos.filter((todo) => todo.state === 'done').length;

    return (
        <div className="mb-3 overflow-hidden rounded-lg border border-border bg-surface-raised">
            <button
                className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-text-muted hover:bg-surface-hover"
                aria-expanded={expanded}
                onClick={onToggle}
            >
                <Icon icon={ListTodo} size={14} className="shrink-0" />
                <span className="shrink-0 font-medium text-text">{t('rows.todos.title')}</span>
                <span className="min-w-0 truncate tabular-nums">{t('rows.todos.progress', { done, total: todos.length })}</span>
                <span className="grow" />
                <Icon icon={ChevronRight} size={12} className={clsx('shrink-0 text-text-faint transition-transform', expanded && 'rotate-90')} />
            </button>
            {expanded && <TodoLines todos={todos} running={running} />}
        </div>
    );
}
