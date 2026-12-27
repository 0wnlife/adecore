import { Banner, Button } from '@adecore/ui';
import { formatClock, formatNumber } from '@adecore/ui/format';
import { CircleAlert, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ChangeAuthor } from '../client/types.ts';
import { shorten } from './command-field.ts';
import type { EditConflict } from './edit-conflicts.ts';
import type { OutsideChange } from './outside-change.ts';
import { describeKey, valueText } from './pending.ts';

// Stands in for the name while the sentence is translated, so a name is never read as part of it.
const NAME = '\u0000';

// Enough to recognize a value by, while a whole text or file would push the table out of view.
const SHOWN_CHARACTERS = 80;

interface OutsideBannerProps {
    change: OutsideChange;
    /* How many edits a person has not submitted. */
    edits: number;
    onReload(): void;
}

/* Says who changed the table on screen and leaves loading it to the person. */
export function OutsideBanner({ change, edits, onReload }: OutsideBannerProps) {
    const { t } = useTranslation('database');

    const sentence = (): string => {
        if (change.wide) {
            return t('table.outside.database', { name: NAME });
        }

        if (edits > 0 || change.kind === 'schema') {
            return t('table.outside.table', { name: NAME });
        }

        return change.count === 1
            ? t('table.outside.rows', { name: NAME })
            : t('table.outside.rowsRepeated', { name: NAME, times: formatNumber(change.count), time: formatClock(change.since) });
    };

    const [before, after] = change.by === undefined ? [t('table.changed')] : sentence().split(NAME);

    return (
        <Banner
            icon={RefreshCw}
            tone="neutral"
            message={
                <>
                    {before}
                    {change.by !== undefined && <Author by={change.by} />}
                    {after}
                    {edits > 0 && ` ${t('table.outside.edits', { count: edits, formatted: formatNumber(edits) })}`}
                </>
            }
            className="shrink-0 pt-2"
        >
            <Button size="xs" onClick={onReload}>
                {t('table.reload')}
            </Button>
        </Banner>
    );
}

function Author({ by }: { by: ChangeAuthor }) {
    if (by.open === undefined) {
        return <span className="font-medium">{by.name}</span>;
    }

    return (
        <button type="button" className="font-medium hover:underline focus-visible:underline" onClick={() => by.open?.()}>
            {by.name}
        </button>
    );
}

interface ConflictBannerProps {
    conflict: EditConflict;
    onUseTheirs(): void;
    onKeepMine(): void;
}

/* One row at a time: what somebody else put in the cells a person edited, and which of the two stays. */
export function ConflictBanner({ conflict, onUseTheirs, onKeepMine }: ConflictBannerProps) {
    const { t } = useTranslation('database');

    const values = Object.entries(conflict.theirs)
        .map(([column, value]) => `${column} = ${shorten(valueText(value), SHOWN_CHARACTERS)}`)
        .join(', ');

    return (
        <Banner icon={CircleAlert} tone="error" message={t('table.outside.conflict', { row: describeKey(conflict.key), values })} className="shrink-0 pt-2">
            <Button size="xs" onClick={onUseTheirs}>
                {t('table.outside.useTheirs')}
            </Button>
            <Button size="xs" onClick={onKeepMine}>
                {t('table.outside.keepMine')}
            </Button>
        </Banner>
    );
}
