import type { ChatOutputSchema, ChatStructuredOutput } from '@adecore/agent-contracts';
import { isRecord } from '@adecore/utils/record';
import { errorText } from './error-text.ts';

/*
 * The JSON Schema a turn answers in. A schema may come from anyone the host lets write one, an agent included, so
 * nothing here generates code or runs a regular expression, and both the schema and the work of a check are bounded.
 * What this cannot check is refused before the turn starts, so an answer called valid was held to every rule in it.
 */

// Claude Code takes the schema on its command line, and Windows allows 32,767 characters for the whole of that.
const MAX_SCHEMA_BYTES = 16 * 1024;
const MAX_SCHEMA_DEPTH = 32;
// A few hundred bytes of nested `$ref` can ask for more work than ever ends. Every key and item a check looks at counts.
const MAX_STEPS = 500_000;
const MAX_VALUE_DEPTH = 256;
// An answer stays on its turn, which the host writes to disk and sends to every client that has the chat open.
const MAX_ANSWER_BYTES = 1024 * 1024;
const MAX_ERRORS = 20;
const MAX_ERROR_LENGTH = 500;

const TYPES = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'] as const;
type JsonType = (typeof TYPES)[number];

/* The rules that hold no schema of their own. */
interface PlainRules {
    readonly type?: JsonType | readonly JsonType[];
    readonly enum?: readonly unknown[];
    readonly const?: unknown;
    readonly required?: readonly string[];
    readonly uniqueItems?: boolean;
    readonly minProperties?: number;
    readonly maxProperties?: number;
    readonly minItems?: number;
    readonly maxItems?: number;
    readonly minLength?: number;
    readonly maxLength?: number;
    readonly minimum?: number;
    readonly maximum?: number;
    readonly exclusiveMinimum?: number;
    readonly exclusiveMaximum?: number;
    readonly multipleOf?: number;
}

/* The rules that hold schemas: one, a list of them, or some by name. */
interface NestedRules {
    readonly additionalProperties?: Schema;
    readonly propertyNames?: Schema;
    readonly items?: Schema;
    readonly not?: Schema;
    readonly prefixItems?: readonly Schema[];
    readonly anyOf?: readonly Schema[];
    readonly oneOf?: readonly Schema[];
    readonly allOf?: readonly Schema[];
    readonly properties?: Readonly<Record<string, Schema>>;
    readonly $defs?: Readonly<Record<string, Schema>>;
    readonly definitions?: Readonly<Record<string, Schema>>;
}

/* An object schema `inspect` went over, so every rule in it has the shape this says. */
interface Rules extends PlainRules, NestedRules {
    readonly $ref?: string;
}

type Schema = Rules | boolean;

/* An answer the CLI itself turned down, with its reasons. */
export type RejectedAnswer = { errors: readonly string[]; value?: unknown };

/* What a backend read as the answer of a turn: the value the CLI gave, or why the CLI itself turned it down. */
export type BackendAnswer = { value: unknown } | RejectedAnswer;

// Say something to a reader or a model and hold nothing back; `format` is one of these in JSON Schema 2020-12 as well.
const ANNOTATIONS = new Set([
    '$schema',
    '$comment',
    'title',
    'description',
    'default',
    'examples',
    'deprecated',
    'readOnly',
    'writeOnly',
    'format',
    'contentEncoding',
    'contentMediaType'
]);

const isType = (value: unknown): boolean => TYPES.some((type) => type === value);
const isCount = (value: unknown): boolean => typeof value === 'number' && Number.isInteger(value) && value >= 0;
const isNumber = (value: unknown): boolean => typeof value === 'number';
const isNames = (value: unknown): boolean => Array.isArray(value) && value.every((name) => typeof name === 'string');

/* What each plain rule has to hold. Typed by the rules, so one without an entry here does not compile. */
const PLAIN_RULES: { readonly [Name in keyof Required<PlainRules>]: (value: unknown) => boolean } = {
    type: (value) => (Array.isArray(value) ? value.length > 0 && value.every(isType) && new Set(value).size === value.length : isType(value)),
    enum: (value) => Array.isArray(value) && value.length > 0,
    const: () => true,
    required: isNames,
    uniqueItems: (value) => typeof value === 'boolean',
    minProperties: isCount,
    maxProperties: isCount,
    minItems: isCount,
    maxItems: isCount,
    minLength: isCount,
    maxLength: isCount,
    minimum: isNumber,
    maximum: isNumber,
    exclusiveMinimum: isNumber,
    exclusiveMaximum: isNumber,
    multipleOf: (value) => typeof value === 'number' && value > 0
};

const NESTED_RULES: { readonly [Name in keyof Required<NestedRules>]: 'schema' | 'list' | 'names' } = {
    additionalProperties: 'schema',
    propertyNames: 'schema',
    items: 'schema',
    not: 'schema',
    prefixItems: 'list',
    anyOf: 'list',
    oneOf: 'list',
    allOf: 'list',
    properties: 'names',
    $defs: 'names',
    definitions: 'names'
};

const plainRules = new Map(Object.entries(PLAIN_RULES));
const nestedRules = new Map(Object.entries(NESTED_RULES));

class SchemaProblem extends Error {}
class TooMuchWork extends Error {}

function token(name: string): string {
    return name.replaceAll('~', '~0').replaceAll('/', '~1');
}

/* A `$ref` inside the document as the path `inspect` keeps a schema under; null for any other. */
function refPath(ref: string): string | null {
    if (ref === '#') {
        return ref;
    }

    if (!ref.startsWith('#/')) {
        return null;
    }

    try {
        const names = decodeURIComponent(ref.slice(2)).split('/');

        return `#/${names.map((name) => token(name.replaceAll('~1', '/').replaceAll('~0', '~'))).join('/')}`;
    } catch {
        return null;
    }
}

/* A schema that was gone over, with what each `$ref` in it stands for. */
interface Inspected {
    readonly root: Schema;
    readonly refs: ReadonlyMap<string, Schema>;
}

/* Walks a schema once and refuses every part of it a check could not hold an answer to. */
function inspect(document: ChatOutputSchema): Inspected {
    const schemas = new Map<string, Schema>();
    const found: { path: string; ref: string }[] = [];

    const visit = (schema: unknown, path: string, depth: number): void => {
        if (typeof schema === 'boolean') {
            schemas.set(path, schema);

            return;
        }

        if (!isRecord(schema)) {
            throw new SchemaProblem(`${path} must be a schema`);
        }

        if (depth > MAX_SCHEMA_DEPTH) {
            throw new SchemaProblem(`it nests deeper than ${MAX_SCHEMA_DEPTH} schemas`);
        }

        // The one place that says so; the loop below makes it true or throws.
        schemas.set(path, schema as Rules);

        for (const [keyword, value] of Object.entries(schema)) {
            const at = `${path}/${token(keyword)}`;

            if (ANNOTATIONS.has(keyword) || (keyword === '$id' && depth === 0)) {
                continue;
            }

            const holds = plainRules.get(keyword);
            const nested = nestedRules.get(keyword);

            if (holds !== undefined) {
                if (!holds(value)) {
                    throw new SchemaProblem(`${at} has a value that keyword does not take`);
                }
            } else if (nested === 'schema') {
                visit(value, at, depth + 1);
            } else if (nested === 'list') {
                if (!Array.isArray(value) || value.length === 0) {
                    throw new SchemaProblem(`${at} must be a list of schemas`);
                }

                value.forEach((entry, i) => visit(entry, `${at}/${i}`, depth + 1));
            } else if (nested === 'names') {
                if (!isRecord(value)) {
                    throw new SchemaProblem(`${at} must hold schemas by name`);
                }

                for (const [name, entry] of Object.entries(value)) {
                    visit(entry, `${at}/${token(name)}`, depth + 1);
                }
            } else if (keyword === '$ref' && typeof value === 'string') {
                found.push({ path: at, ref: value });
            } else {
                throw new SchemaProblem(`${at} is not supported`);
            }
        }
    };

    visit(document, '#', 0);
    const refs = new Map<string, Schema>();

    for (const { path, ref } of found) {
        const target = schemas.get(refPath(ref) ?? '');

        if (target === undefined) {
            throw new SchemaProblem(`${path} must point at a schema inside this one`);
        }

        refs.set(ref, target);
    }

    return { root: schemas.get('#')!, refs };
}

/* The schema as plain JSON of its own, or why no turn can answer in it. */
export function readOutputSchema(input: unknown): { schema: ChatOutputSchema } | { problem: string } {
    try {
        const text = JSON.stringify(input);

        if (text !== undefined && Buffer.byteLength(text) > MAX_SCHEMA_BYTES) {
            return { problem: `it is larger than ${MAX_SCHEMA_BYTES / 1024} KiB` };
        }

        const schema: unknown = text === undefined ? undefined : JSON.parse(text);

        if (!isRecord(schema) || schema.type !== 'object') {
            // Both Claude and Codex refuse any other root.
            return { problem: 'its root must have "type": "object"' };
        }

        inspect(schema);

        return { schema };
    } catch (error) {
        return { problem: error instanceof SchemaProblem ? error.message : `it is not JSON (${errorText(error)})` };
    }
}

/* Why no turn can answer in this schema, or null when one can. For a host that takes a schema in long before it runs. */
export function outputSchemaProblem(schema: unknown): string | null {
    const read = readOutputSchema(schema);

    return 'problem' in read ? read.problem : null;
}

function typeOf(value: unknown): string {
    return value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
}

/* Where a value sits in the answer, written out only for an error that is kept. */
interface Place {
    readonly parent: Place | null;
    readonly name: string | number;
}

function pointer(place: Place | null): string {
    const names: string[] = [];

    for (let at = place; at !== null; at = at.parent) {
        names.unshift(token(String(at.name)));
    }

    return `/${names.join('/')}`;
}

/* What was wrong with a value. With no room it only knows that something was, which is all `anyOf` and the like ask. */
class Failures {
    readonly texts: string[] = [];
    any = false;
    private readonly room: number;

    constructor(room: number) {
        this.room = room;
    }

    add(place: Place | null, text: () => string): void {
        this.any = true;

        if (this.texts.length < this.room) {
            this.texts.push(`${pointer(place)}: ${text()}`.slice(0, MAX_ERROR_LENGTH));
        }
    }
}

class Check {
    private readonly inspected: Inspected;
    private steps = 0;

    constructor(inspected: Inspected) {
        this.inspected = inspected;
    }

    run(value: unknown): readonly string[] {
        const failures = new Failures(MAX_ERRORS);
        this.check(this.inspected.root, value, null, failures, 0);

        return failures.texts;
    }

    private spend(steps: number): void {
        this.steps += steps;

        if (this.steps > MAX_STEPS) {
            throw new TooMuchWork();
        }
    }

    private passes(schema: Schema, value: unknown, depth: number): boolean {
        const failures = new Failures(0);
        this.check(schema, value, null, failures, depth);

        return !failures.any;
    }

    private check(schema: Schema, value: unknown, place: Place | null, failures: Failures, depth: number): void {
        this.spend(1);

        if (depth > MAX_VALUE_DEPTH) {
            throw new TooMuchWork();
        }

        if (typeof schema === 'boolean') {
            if (!schema) {
                failures.add(place, () => 'is not allowed');
            }

            return;
        }

        const target = schema.$ref === undefined ? undefined : this.inspected.refs.get(schema.$ref);

        if (target !== undefined) {
            this.check(target, value, place, failures, depth + 1);
        }

        if (schema.type !== undefined) {
            const types: readonly string[] = typeof schema.type === 'string' ? [schema.type] : schema.type;

            if (!types.includes(typeOf(value)) && !(types.includes('integer') && Number.isInteger(value))) {
                failures.add(place, () => `must be ${types.join(' or ')}`);

                return;
            }
        }

        if (schema.enum !== undefined) {
            const key = this.keyOf(value);

            if (!schema.enum.some((entry) => this.keyOf(entry) === key)) {
                failures.add(place, () => 'must be one of the values of enum');
            }
        }

        if (Object.hasOwn(schema, 'const') && this.keyOf(schema.const) !== this.keyOf(value)) {
            failures.add(place, () => 'must be the value of const');
        }

        for (const entry of schema.allOf ?? []) {
            this.check(entry, value, place, failures, depth + 1);
        }

        if (schema.anyOf !== undefined && !schema.anyOf.some((entry) => this.passes(entry, value, depth + 1))) {
            failures.add(place, () => 'must match a schema of anyOf');
        }

        if (schema.oneOf !== undefined && schema.oneOf.filter((entry) => this.passes(entry, value, depth + 1)).length !== 1) {
            failures.add(place, () => 'must match exactly one schema of oneOf');
        }

        if (schema.not !== undefined && this.passes(schema.not, value, depth + 1)) {
            failures.add(place, () => 'must not match the schema of not');
        }

        if (typeof value === 'string') {
            this.checkString(schema, value, place, failures);
        } else if (typeof value === 'number') {
            this.checkNumber(schema, value, place, failures);
        } else if (Array.isArray(value)) {
            this.checkArray(schema, value, place, failures, depth);
        } else if (isRecord(value)) {
            this.checkObject(schema, value, place, failures, depth);
        }
    }

    private checkString({ minLength, maxLength }: Rules, value: string, place: Place | null, failures: Failures): void {
        if (minLength === undefined && maxLength === undefined) {
            return;
        }

        this.spend(Math.ceil(value.length / 100));
        // JSON Schema counts code points, where `length` counts a character outside the basic plane twice.
        let length = 0;

        for (const _ of value) {
            length += 1;
        }

        if (minLength !== undefined && length < minLength) {
            failures.add(place, () => `must have at least ${minLength} characters`);
        }

        if (maxLength !== undefined && length > maxLength) {
            failures.add(place, () => `must have at most ${maxLength} characters`);
        }
    }

    private checkNumber(schema: Rules, value: number, place: Place | null, failures: Failures): void {
        const { minimum, maximum, exclusiveMinimum, exclusiveMaximum, multipleOf } = schema;

        if (minimum !== undefined && value < minimum) {
            failures.add(place, () => `must be at least ${minimum}`);
        }

        if (maximum !== undefined && value > maximum) {
            failures.add(place, () => `must be at most ${maximum}`);
        }

        if (exclusiveMinimum !== undefined && value <= exclusiveMinimum) {
            failures.add(place, () => `must be more than ${exclusiveMinimum}`);
        }

        if (exclusiveMaximum !== undefined && value >= exclusiveMaximum) {
            failures.add(place, () => `must be less than ${exclusiveMaximum}`);
        }

        if (multipleOf !== undefined) {
            const times = value / multipleOf;

            // 0.3 / 0.1 is a hair under 3 in binary, and still a multiple.
            if (!(Math.abs(times - Math.round(times)) <= Math.abs(times) * Number.EPSILON * 2)) {
                failures.add(place, () => `must be a multiple of ${multipleOf}`);
            }
        }
    }

    private checkArray(schema: Rules, value: readonly unknown[], place: Place | null, failures: Failures, depth: number): void {
        const { minItems, maxItems, uniqueItems, items, prefixItems = [] } = schema;

        if (minItems !== undefined && value.length < minItems) {
            failures.add(place, () => `must have at least ${minItems} items`);
        }

        if (maxItems !== undefined && value.length > maxItems) {
            failures.add(place, () => `must have at most ${maxItems} items`);
        }

        if (uniqueItems === true && new Set(value.map((entry) => this.keyOf(entry))).size !== value.length) {
            failures.add(place, () => 'must not hold the same item twice');
        }

        // Items no rule is about are left alone, so each one visited here is counted by its own check.
        const ruled = items === undefined ? Math.min(prefixItems.length, value.length) : value.length;

        for (let i = 0; i < ruled; i++) {
            const rule = prefixItems[i] ?? items;

            if (rule !== undefined) {
                this.check(rule, value[i], { parent: place, name: i }, failures, depth + 1);
            }
        }
    }

    private checkObject(schema: Rules, value: Record<string, unknown>, place: Place | null, failures: Failures, depth: number): void {
        const { properties, additionalProperties, propertyNames, required = [], minProperties, maxProperties } = schema;
        this.spend(required.length);

        for (const name of required) {
            if (!Object.hasOwn(value, name)) {
                failures.add(place, () => `must have "${name}"`);
            }
        }

        if ((properties ?? additionalProperties ?? propertyNames ?? minProperties ?? maxProperties) === undefined) {
            return;
        }

        const names = Object.keys(value);
        this.spend(names.length);

        if (minProperties !== undefined && names.length < minProperties) {
            failures.add(place, () => `must have at least ${minProperties} properties`);
        }

        if (maxProperties !== undefined && names.length > maxProperties) {
            failures.add(place, () => `must have at most ${maxProperties} properties`);
        }

        if ((properties ?? additionalProperties ?? propertyNames) === undefined) {
            return;
        }

        for (const name of names) {
            const rule = properties !== undefined && Object.hasOwn(properties, name) ? properties[name] : additionalProperties;
            const at: Place = { parent: place, name };

            if (rule !== undefined) {
                this.check(rule, value[name], at, failures, depth + 1);
            }

            if (propertyNames !== undefined && !this.passes(propertyNames, name, depth + 1)) {
                failures.add(at, () => `must not have a property named "${name}"`);
            }
        }
    }

    /* One text per JSON value, whatever order its keys came in. */
    private keyOf(value: unknown, depth = 0): string {
        this.spend(1);

        if (depth > MAX_VALUE_DEPTH) {
            throw new TooMuchWork();
        }

        if (Array.isArray(value)) {
            return `[${value.map((entry) => this.keyOf(entry, depth + 1)).join()}]`;
        }

        if (isRecord(value)) {
            return `{${Object.keys(value)
                .sort()
                .map((name) => `${this.keyOf(name)}:${this.keyOf(value[name], depth + 1)}`)
                .join()}}`;
        }

        if (typeof value === 'string') {
            this.spend(Math.ceil(value.length / 100));
        }

        // JSON writes -0 as 0, which is the same number to a schema too.
        return JSON.stringify(value) ?? 'undefined';
    }
}

/* What is wrong with an answer, one line per problem with the path of the value it is about; empty for a valid one. */
function outputErrors(schema: ChatOutputSchema, value: unknown): readonly string[] {
    try {
        return new Check(inspect(schema)).run(value);
    } catch (error) {
        return [error instanceof TooMuchWork ? '/: takes too much work to check' : `/: could not be checked (${errorText(error)})`];
    }
}

function nestsTooDeep(answer: unknown): boolean {
    const left: { value: unknown; depth: number }[] = [{ value: answer, depth: 0 }];

    for (let next = left.pop(); next !== undefined; next = left.pop()) {
        const { value, depth } = next;

        if (typeof value !== 'object' || value === null) {
            continue;
        }

        if (depth >= MAX_VALUE_DEPTH) {
            return true;
        }

        for (const entry of Object.values(value)) {
            left.push({ value: entry, depth: depth + 1 });
        }
    }

    return false;
}

/*
 * Why an answer cannot stay on its turn, whatever its schema says of it: one that nests deep enough cannot be written as
 * JSON at all, and would keep the whole chat from being saved.
 */
function keepingProblem(value: unknown): string | null {
    if (nestsTooDeep(value)) {
        return `/: nests deeper than ${MAX_VALUE_DEPTH} values`;
    }

    return Buffer.byteLength(JSON.stringify(value) ?? '') > MAX_ANSWER_BYTES ? `/: is larger than ${MAX_ANSWER_BYTES / 1024 / 1024} MiB` : null;
}

/* What a finished turn that was asked for this schema came back with. */
export function structuredOutputOf(schema: ChatOutputSchema, answer: BackendAnswer | undefined): ChatStructuredOutput {
    if (answer === undefined) {
        return { state: 'missing' };
    }

    const problem = keepingProblem(answer.value);

    if ('errors' in answer) {
        return {
            state: 'invalid',
            errors: [...answer.errors, ...(problem === null ? [] : [problem])],
            ...(answer.value === undefined || problem !== null ? {} : { value: answer.value })
        };
    }

    if (problem !== null) {
        return { state: 'invalid', errors: [problem] };
    }

    const errors = outputErrors(schema, answer.value);

    return errors.length === 0 ? { state: 'valid', value: answer.value } : { state: 'invalid', errors: [...errors], value: answer.value };
}

/* The answer of a CLI that gives it as the text of a message. */
export function jsonAnswer(text: string): BackendAnswer | undefined {
    if (text.trim() === '') {
        return undefined;
    }

    try {
        return { value: JSON.parse(text) };
    } catch (error) {
        return { errors: [`/: is not JSON (${errorText(error)})`], value: text };
    }
}
