import { useEffect } from 'react';
import { useDatabaseClient } from './client-context.ts';
import type { RowsChange, SchemaChange } from './client/types.ts';
import { useStableCallback } from './use-stable-callback.ts';

/* Calls `onChange` when the shape of this schema changed, or of its connection when the change names no schema. */
export function useSchemaChange(connectionId: string, schema: string, onChange: (change: SchemaChange) => void): void {
    const client = useDatabaseClient();
    const notify = useStableCallback(onChange);

    useEffect(
        () =>
            client.onSchemaChange((change) => {
                if (change.connectionId === connectionId && (change.schema === undefined || change.schema === schema)) {
                    notify(change);
                }
            }),
        [client, connectionId, schema, notify]
    );
}

/* Calls `onChange` when rows of this table changed, or may have, since the change does not say of which table or schema. */
export function useRowsChange(connectionId: string, schema: string, table: string, onChange: (change: RowsChange) => void): void {
    const client = useDatabaseClient();
    const notify = useStableCallback(onChange);

    useEffect(
        () =>
            client.onRowsChange((change) => {
                if (change.connectionId === connectionId && (change.schema ?? schema) === schema && (change.table ?? table) === table) {
                    notify(change);
                }
            }),
        [client, connectionId, schema, table, notify]
    );
}
