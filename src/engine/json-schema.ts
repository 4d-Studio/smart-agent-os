// Minimal JSON-Schema subset for structured output contracts (SPEC §5 calls
// the field a "zod-compatible JSON schema"). Supported keywords: type,
// properties, required, items, enum. Anything else is refused at
// definition-save time, so no contract silently goes unvalidated.

export interface JsonSchema {
  type?: 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null';
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
}

const KEYWORDS = new Set(['type', 'properties', 'required', 'items', 'enum']);
const TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);

// Returns [] when the schema uses only the supported subset; exact errors
// otherwise. `requireType` (used for top-level structured contracts, BUGS #28)
// refuses type-less schemas — without an explicit `type`, a schema of only
// properties/required used to accept ANY non-object value.
export function schemaShapeErrors(
  schema: unknown,
  path = 'schema',
  opts: { requireType?: boolean } = {},
): string[] {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
    return [`${path}: must be an object`];
  }
  const errors: string[] = [];
  const obj = schema as Record<string, unknown>;
  if (opts.requireType === true && obj.type === undefined) {
    errors.push(
      `${path}.type: required — a structured contract must declare its top-level type (object|array|string|number|integer|boolean|null)`,
    );
  }
  for (const key of Object.keys(obj)) {
    if (!KEYWORDS.has(key)) {
      errors.push(`${path}.${key}: unsupported keyword (supported: type, properties, required, items, enum)`);
    }
  }
  if (obj.type !== undefined && (typeof obj.type !== 'string' || !TYPES.has(obj.type))) {
    errors.push(`${path}.type: must be one of object|array|string|number|integer|boolean|null`);
  }
  if (obj.required !== undefined) {
    if (!Array.isArray(obj.required) || obj.required.some((r) => typeof r !== 'string')) {
      errors.push(`${path}.required: must be an array of strings`);
    }
  }
  if (obj.enum !== undefined && !Array.isArray(obj.enum)) {
    errors.push(`${path}.enum: must be an array`);
  }
  if (obj.properties !== undefined) {
    if (obj.properties === null || typeof obj.properties !== 'object' || Array.isArray(obj.properties)) {
      errors.push(`${path}.properties: must be an object`);
    } else {
      for (const [name, sub] of Object.entries(obj.properties)) {
        errors.push(...schemaShapeErrors(sub, `${path}.properties.${name}`));
      }
    }
  }
  if (obj.items !== undefined) {
    errors.push(...schemaShapeErrors(obj.items, `${path}.items`));
  }
  return errors;
}

function typeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value; // object | string | number | boolean
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

// Returns [] when the value conforms; exact errors otherwise.
export function validateAgainstSchema(value: unknown, schema: JsonSchema, path = '$'): string[] {
  const errors: string[] = [];
  if (schema.enum !== undefined && !schema.enum.some((e) => sameJson(e, value))) {
    errors.push(`${path}: not one of the allowed enum values`);
  }
  if (schema.type !== undefined) {
    const actual = typeOf(value);
    const ok =
      schema.type === 'integer'
        ? typeof value === 'number' && Number.isInteger(value)
        : actual === schema.type;
    if (!ok) {
      errors.push(`${path}: expected ${schema.type}, got ${actual}`);
      return errors; // wrong type — deeper checks would only add noise
    }
  }
  if (schema.type === 'object' || schema.properties !== undefined || schema.required !== undefined) {
    // properties/required imply object-ness even without type: 'object' —
    // a bare string must not sail past an object schema (BUGS #28).
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      errors.push(`${path}: expected object, got ${typeOf(value)}`);
      return errors;
    }
    const record = value as Record<string, unknown>;
    for (const key of schema.required ?? []) {
      if (!(key in record)) errors.push(`${path}.${key}: required property missing`);
    }
    for (const [key, sub] of Object.entries(schema.properties ?? {})) {
      if (key in record) errors.push(...validateAgainstSchema(record[key], sub, `${path}.${key}`));
    }
  }
  if (schema.items !== undefined && Array.isArray(value)) {
    value.forEach((item, i) => errors.push(...validateAgainstSchema(item, schema.items as JsonSchema, `${path}[${i}]`)));
  }
  return errors;
}
