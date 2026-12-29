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
// A few hundred bytes of nested `$ref` can ask for more work than ever ends.
const MAX_STEPS = 200_000;
const MAX_VALUE_DEPTH = 256;
const MAX_ERRORS = 20;

type Schema = Record<string, unknown> | boolean;

/* What a backend read as the answer of a turn: the value the CLI gave, or why the CLI itself turned it down. */
export type BackendAnswer = { value: unknown } | { errors: readonly string[]; value?: unknown };

const TYPES = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'];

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

const isCount = (value: unknown): boolean => typeof value === 'number' && Number.isInteger(value) && value >= 0;
const isNumber = (value: unknown): boolean => typeof value === 'number';
const isNames = (value: unknown): boolean => Array.isArray(value) && value.every((name) => typeof name === 'string');

/* Every keyword that takes no schema, with what it has to hold. */
const PLAIN_KEYWORDS = new Map<string, (value: unknown) => boolean>([
    ['type', (value) => (Array.isArray(value) ? value.length > 0 && value.every((type) => TYPES.includes(type as string)) : TYPES.includes(value as string))],
    ['enum', (value) => Array.isArray(value) && value.length > 0],
    ['const', () => true],
    ['required', isNames],
    ['uniqueItems', (value) => typeof value === 'boolean'],
    ['minProperties', isCount],
    ['maxProperties', isCount],
    ['minItems', isCount],
    ['maxItems', isCount],
    ['minLength', isCount],
    ['maxLength', isCount],
    ['minimum', isNumber],
    ['maximum', isNumber],
    ['exclusiveMinimum', isNumber],
    ['exclusiveMaximum', isNumber],
    ['multipleOf', (value) => typeof value === 'number' && value > 0]
]);

const SCHEMA_KEYWORDS = new Set(['additionalProperties', 'propertyNames', 'items', 'not']);
const SCHEMA_LIST_KEYWORDS = new Set(['prefixItems', 'anyOf', 'oneOf', 'allOf']);
const SCHEMA_MAP_KEYWORDS = new Set(['properties', '$defs', 'definitions']);

class SchemaProblem extends Error {}
class TooMuchWork extends Error {}

function token(name: string): string {
    return name.replaceAll('~', '~0').replaceAll('/', '~1');
}

/* The schema a `$ref` inside the document points at, or undefined for one that points at nothing. */
function resolveRef(root: unknown, ref: string): unknown {
    if (ref === '#') {
        return root;
    }

    if (!ref.startsWith('#/')) {
        return undefined;
    }

    let at: unknown = root;

    try {
        for (const part of decodeURIComponent(ref.slice(2)).split('/')) {
            const name = part.replaceAll('~1', '/').replaceAll('~0', '~');

            if (typeof at !== 'object' || at === null || !Object.hasOwn(at, name)) {
                return undefined;
            }

            at = (at as Record<string, unknown>)[name];
        }
    } catch {
        return undefined;
    }

    return at;
}

/* Walks a schema once and refuses every part of it a check could not hold an answer to. */
function inspect(root: Record<string, unknown>): void {
    const seen = new Set<unknown>();
    const refs: { path: string; ref: string }[] = [];

    const visit = (schema: unknown, path: string, depth: number): void => {
        if (typeof schema === 'boolean') {
            return;
        }

        if (!isRecord(schema)) {
            throw new SchemaProblem(`${path} must be a schema`);
        }

        if (depth > MAX_SCHEMA_DEPTH) {
            throw new SchemaProblem(`it nests deeper than ${MAX_SCHEMA_DEPTH} schemas`);
        }

        seen.add(schema);

        for (const [keyword, value] of Object.entries(schema)) {
            const at = `${path}/${token(keyword)}`;

            if (ANNOTATIONS.has(keyword) || (keyword === '$id' && depth === 0)) {
                continue;
            }

            const holds = PLAIN_KEYWORDS.get(keyword);

            if (holds !== undefined) {
                if (!holds(value)) {
                    throw new SchemaProblem(`${at} has a value that keyword does not take`);
                }
            } else if (SCHEMA_KEYWORDS.has(keyword)) {
                visit(value, at, depth + 1);
            } else if (SCHEMA_LIST_KEYWORDS.has(keyword)) {
                if (!Array.isArray(value) || value.length === 0) {
                    throw new SchemaProblem(`${at} must be a list of schemas`);
                }

                value.forEach((entry, i) => visit(entry, `${at}/${i}`, depth + 1));
            } else if (SCHEMA_MAP_KEYWORDS.has(keyword)) {
                if (!isRecord(value)) {
                    throw new SchemaProblem(`${at} must hold schemas by name`);
                }

                for (const [name, entry] of Object.entries(value)) {
                    visit(entry, `${at}/${token(name)}`, depth + 1);
                }
            } else if (keyword === '$ref' && typeof value === 'string') {
                refs.push({ path: at, ref: value });
            } else {
                throw new SchemaProblem(`${at} is not supported`);
            }
        }
    };

    visit(root, '#', 0);

    for (const { path, ref } of refs) {
        const target = resolveRef(root, ref);

        if (typeof target !== 'boolean' && !seen.has(target)) {
            throw new SchemaProblem(`${path} must point at a schema inside this one`);
        }
    }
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

class Check {
    readonly errors: string[] = [];
    private readonly root: Schema;
    private steps = 0;

    constructor(root: Schema) {
        this.root = root;
    }

    run(value: unknown): readonly string[] {
        this.check(this.root, value, '', this.errors, 0);

        return this.errors;
    }

    private spend(steps: number): void {
        this.steps += steps;

        if (this.steps > MAX_STEPS) {
            throw new TooMuchWork();
        }
    }

    private passes(schema: Schema, value: unknown, path: string, depth: number): boolean {
        const errors: string[] = [];
        this.check(schema, value, path, errors, depth);

        return errors.length === 0;
    }

    private check(schema: Schema, value: unknown, path: string, errors: string[], depth: number): void {
        this.spend(1);

        if (depth > MAX_VALUE_DEPTH) {
            throw new TooMuchWork();
        }

        const fail = (text: string): void => {
            if (errors.length < MAX_ERRORS) {
                errors.push(`${path === '' ? '/' : path}: ${text}`);
            }
        };

        if (typeof schema === 'boolean') {
            if (!schema) {
                fail('is not allowed');
            }

            return;
        }

        if (typeof schema.$ref === 'string') {
            this.check(resolveRef(this.root, schema.$ref) as Schema, value, path, errors, depth + 1);
        }

        if (schema.type !== undefined) {
            const types = (Array.isArray(schema.type) ? schema.type : [schema.type]) as string[];
            const type = typeOf(value);

            if (!types.includes(type) && !(types.includes('integer') && Number.isInteger(value))) {
                fail(`must be ${types.join(' or ')}`);

                return;
            }
        }

        if (Array.isArray(schema.enum)) {
            const key = this.keyOf(value);

            if (!schema.enum.some((entry) => this.keyOf(entry) === key)) {
                fail('must be one of the values of enum');
            }
        }

        if (Object.hasOwn(schema, 'const') && this.keyOf(schema.const) !== this.keyOf(value)) {
            fail('must be the value of const');
        }

        const all = (schema.allOf ?? []) as Schema[];
        const any = schema.anyOf as Schema[] | undefined;
        const one = schema.oneOf as Schema[] | undefined;

        for (const entry of all) {
            this.check(entry, value, path, errors, depth + 1);
        }

        if (any !== undefined && !any.some((entry) => this.passes(entry, value, path, depth + 1))) {
            fail('must match a schema of anyOf');
        }

        if (one !== undefined && one.filter((entry) => this.passes(entry, value, path, depth + 1)).length !== 1) {
            fail('must match exactly one schema of oneOf');
        }

        if (schema.not !== undefined && this.passes(schema.not as Schema, value, path, depth + 1)) {
            fail('must not match the schema of not');
        }

        if (typeof value === 'string') {
            this.checkString(schema, value, fail);
        } else if (typeof value === 'number') {
            this.checkNumber(schema, value, fail);
        } else if (Array.isArray(value)) {
            this.checkArray(schema, value, path, errors, fail, depth);
        } else if (isRecord(value)) {
            this.checkObject(schema, value, path, errors, fail, depth);
        }
    }

    private checkString(schema: Record<string, unknown>, value: string, fail: (text: string) => void): void {
        if (schema.minLength === undefined && schema.maxLength === undefined) {
            return;
        }

        this.spend(Math.ceil(value.length / 100));
        // JSON Schema counts code points, where `length` counts a character outside the basic plane twice.
        let length = 0;

        for (const _ of value) {
            length += 1;
        }

        if (length < ((schema.minLength as number | undefined) ?? 0)) {
            fail(`must have at least ${schema.minLength as number} characters`);
        }

        if (length > ((schema.maxLength as number | undefined) ?? Infinity)) {
            fail(`must have at most ${schema.maxLength as number} characters`);
        }
    }

    private checkNumber(schema: Record<string, unknown>, value: number, fail: (text: string) => void): void {
        const { minimum, maximum, exclusiveMinimum, exclusiveMaximum, multipleOf } = schema as Record<string, number | undefined>;

        if (minimum !== undefined && value < minimum) {
            fail(`must be at least ${minimum}`);
        }

        if (maximum !== undefined && value > maximum) {
            fail(`must be at most ${maximum}`);
        }

        if (exclusiveMinimum !== undefined && value <= exclusiveMinimum) {
            fail(`must be more than ${exclusiveMinimum}`);
        }

        if (exclusiveMaximum !== undefined && value >= exclusiveMaximum) {
            fail(`must be less than ${exclusiveMaximum}`);
        }

        if (multipleOf !== undefined) {
            const times = value / multipleOf;

            // 0.3 / 0.1 is a hair under 3 in binary, and still a multiple.
            if (!(Math.abs(times - Math.round(times)) <= Math.abs(times) * Number.EPSILON * 2)) {
                fail(`must be a multiple of ${multipleOf}`);
            }
        }
    }

    private checkArray(schema: Record<string, unknown>, value: unknown[], path: string, errors: string[], fail: (text: string) => void, depth: number): void {
        if (value.length < ((schema.minItems as number | undefined) ?? 0)) {
            fail(`must have at least ${schema.minItems as number} items`);
        }

        if (value.length > ((schema.maxItems as number | undefined) ?? Infinity)) {
            fail(`must have at most ${schema.maxItems as number} items`);
        }

        if (schema.uniqueItems === true && new Set(value.map((entry) => this.keyOf(entry))).size !== value.length) {
            fail('must not hold the same item twice');
        }

        const prefix = (schema.prefixItems ?? []) as Schema[];

        value.forEach((entry, i) => {
            const rule = (i < prefix.length ? prefix[i] : schema.items) as Schema | undefined;

            if (rule !== undefined) {
                this.check(rule, entry, `${path}/${i}`, errors, depth + 1);
            }
        });
    }

    private checkObject(
        schema: Record<string, unknown>,
        value: Record<string, unknown>,
        path: string,
        errors: string[],
        fail: (text: string) => void,
        depth: number
    ): void {
        const names = Object.keys(value);
        const properties = (schema.properties ?? {}) as Record<string, Schema>;
        const required = (schema.required ?? []) as string[];
        this.spend(required.length);

        for (const name of required) {
            if (!Object.hasOwn(value, name)) {
                fail(`must have "${name}"`);
            }
        }

        if (names.length < ((schema.minProperties as number | undefined) ?? 0)) {
            fail(`must have at least ${schema.minProperties as number} properties`);
        }

        if (names.length > ((schema.maxProperties as number | undefined) ?? Infinity)) {
            fail(`must have at most ${schema.maxProperties as number} properties`);
        }

        for (const name of names) {
            const at = `${path}/${token(name)}`;
            const rule = Object.hasOwn(properties, name) ? properties[name] : (schema.additionalProperties as Schema | undefined);

            if (rule !== undefined) {
                this.check(rule, value[name], at, errors, depth + 1);
            }

            if (schema.propertyNames !== undefined && !this.passes(schema.propertyNames as Schema, name, at, depth + 1)) {
                fail(`must not have a property named "${name}"`);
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
                .map((name) => `${JSON.stringify(name)}:${this.keyOf(value[name], depth + 1)}`)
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
        return new Check(schema).run(value);
    } catch (error) {
        return [error instanceof TooMuchWork ? '/: takes too much work to check' : `/: could not be checked (${errorText(error)})`];
    }
}

/* What a finished turn that was asked for this schema came back with. */
export function structuredOutputOf(schema: ChatOutputSchema, answer: BackendAnswer | undefined): ChatStructuredOutput {
    if (answer === undefined) {
        return { state: 'missing' };
    }

    if ('errors' in answer) {
        return { state: 'invalid', errors: [...answer.errors], ...(answer.value === undefined ? {} : { value: answer.value }) };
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
