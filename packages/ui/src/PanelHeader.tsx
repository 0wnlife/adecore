import { useRender } from '@base-ui/react/use-render';
import clsx from 'clsx';
import type { ReactNode } from 'react';
import { SectionLabel } from './SectionLabel.tsx';

export type PanelHeaderVariant = 'toolbar' | 'title-bar' | 'pane';

export type PanelHeaderProps = useRender.ComponentProps<'header'> & {
    /* Left out when the caller lays out the name itself. */
    title?: ReactNode;

    /* What the header stands beside, which decides its height and its lines. */
    variant?: PanelHeaderVariant;
};

const VARIANT_CLASS: Record<PanelHeaderVariant, string> = {
    toolbar: 'h-12 border-b border-border pr-2 pl-3',
    /* Both lines stop short of the edges, so the header reads on from the title bar. The one below starts with the name
       and ends with the icon of a small button at the end. */
    'title-bar':
        "relative h-[47px] pr-[9px] pl-4 before:absolute before:inset-x-4 before:bottom-0 before:h-px before:bg-border before:content-[''] after:absolute after:top-3.5 after:left-0 after:h-5 after:w-px after:bg-border after:content-['']",
    pane: 'h-10 border-b border-border pr-1.5 pl-4'
};

export function PanelHeader({ title, variant = 'toolbar', render, className, ref, children, ...props }: PanelHeaderProps) {
    return useRender({
        render,
        ref,
        defaultTagName: 'header',
        props: {
            ...props,
            className: clsx('flex shrink-0 items-center gap-2', VARIANT_CLASS[variant], className),
            children: (
                <>
                    {title !== undefined && <SectionLabel className="shrink-0">{title}</SectionLabel>}
                    {children}
                </>
            )
        }
    });
}
