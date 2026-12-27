import { messageOf } from '@adecore/ui';
import { useCallback, useRef } from 'react';
import type { DatabaseSession } from '../client/types.ts';
import type { RowsResult, TableStructure, Value } from '../protocol/index.ts';
import { useLoaded } from './useLoaded.ts';

/*
 * One read of a table. Its rows are told apart by the row key of its structure, so the two are read and
 * replaced together: old rows under a new key would send an edit to another record.
 */
export interface TablePage {
    /* `null` when only the rows could be read, which leaves them read only. */
    readonly structure: TableStructure | null;
    readonly structureError: string | null;
    readonly rows: RowsResult;
    readonly offset: number;
    /* The whole values read of cells the page only has a preview of, by `originalKey`. `undefined` when two reads did not agree. */
    readonly originals: Map<string, Value | undefined>;
}

interface PageQuery {
    readonly where: string;
    readonly orderBy: string;
    readonly offset: number;
    readonly limit: number;
}

interface TablePageState {
    /* The last page that arrived; it stays while the next one loads, and when that one fails. */
    readonly page: TablePage | null;
    /* The page is the answer to what was asked last. Only then do its rows stand for what an edit would change. */
    readonly current: boolean;
    readonly loading: boolean;
    readonly error: string | null;
    reload(): void;
    /* The structure may have changed, so whichever page loads next reads it again. */
    expireStructure(): void;
}

export function originalKey(row: number, column: string): string {
    return `${row}:${column}`;
}

export function useTablePage(session: DatabaseSession, schema: string, table: string, { where, orderBy, offset, limit }: PageQuery): TablePageState {
    const wanted = useRef(0);
    const known = useRef<{ version: number; structure: TableStructure } | null>(null);

    const load = useLoaded(
        async (signal): Promise<TablePage> => {
            const version = wanted.current;
            const kept = known.current?.version === version ? known.current.structure : null;

            const reading: Promise<Pick<TablePage, 'structure' | 'structureError'>> =
                kept === null
                    ? session.structure(schema, table, { signal }).then(
                          (structure) => ({ structure, structureError: null }),
                          (error: unknown) => {
                              // The first page is worth showing without it; a later one would replace a page that has both.
                              if (known.current !== null) {
                                  throw error;
                              }

                              return { structure: null, structureError: messageOf(error) };
                          }
                      )
                    : Promise.resolve({ structure: kept, structureError: null });

            const [shape, rows] = await Promise.all([
                reading,
                session.rows(schema, table, { where: where || undefined, orderBy: orderBy || undefined, offset, limit }, { signal })
            ]);

            if (shape.structure !== null && !signal.aborted) {
                known.current = { version, structure: shape.structure };
            }

            return { ...shape, rows, offset, originals: new Map() };
        },
        JSON.stringify([where, orderBy, offset, limit])
    );

    return {
        page: load.value,
        current: load.value !== null && !load.loading && load.error === null,
        loading: load.loading,
        error: load.error ?? load.value?.structureError ?? null,
        reload: load.reload,
        expireStructure: useCallback(() => {
            wanted.current++;
        }, [])
    };
}
