function partsOf(version: string): number[] | null {
    return /(\d+)\.(\d+)\.(\d+)/.exec(version)?.slice(1).map(Number) ?? null;
}

/* How an `x.y.z` version compares with another, as a sort does; null when either is not one. */
function compared(version: string, other: string): number | null {
    const left = partsOf(version);
    const right = partsOf(other);

    if (left === null || right === null) {
        return null;
    }

    return left.map((part, i) => part - (right[i] ?? 0)).find((difference) => difference !== 0) ?? 0;
}

/* Whether an `x.y.z` version is older than the floor; a version that is not one says nothing. */
export function olderThan(version: string, floor: string): boolean {
    return (compared(version, floor) ?? 0) < 0;
}

/* Whether a version certainly is the floor or newer; one that is not `x.y.z` never is. */
export function atLeast(version: string, floor: string): boolean {
    return (compared(version, floor) ?? -1) >= 0;
}
