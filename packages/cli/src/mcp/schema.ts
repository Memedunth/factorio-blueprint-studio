/** The part of JSON Schema that the tools use: one description serves the client and the check of its arguments. */
export interface Schema {
  /** Left out where an enumeration mixes words and numbers. */
  type?: 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean';
  description?: string;
  enum?: ReadonlyArray<string | number>;
  properties?: Readonly<Record<string, Schema>>;
  required?: readonly string[];
  additionalProperties?: false | Schema;
  items?: Schema;
  minItems?: number;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
}

const typeOf = (value: unknown) => (Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value);

/** What is wrong with a value, each with the place; empty when it fits. */
export function problems(value: unknown, schema: Schema, path = 'arguments'): string[] {
  if (schema.enum) return schema.enum.includes(value as string) ? [] : [`${path} must be one of ${schema.enum.map((one) => JSON.stringify(one)).join(', ')}`];
  const type = typeOf(value);
  if (type !== (schema.type === 'integer' ? 'number' : schema.type)) return [`${path} must be of type ${schema.type}, not ${type}`];
  if (schema.type === 'object') {
    const { properties = {}, required = [], additionalProperties } = schema;
    const fields = value as Record<string, unknown>;
    return [
      ...required.filter((key) => !Object.hasOwn(fields, key)).map((key) => `${path}.${key} is missing`),
      ...Object.entries(fields).flatMap(([key, field]) => {
        const own = Object.hasOwn(properties, key) ? properties[key] : additionalProperties;
        return own ? problems(field, own, `${path}.${key}`) : [`${path}.${key} is unknown; known: ${Object.keys(properties).join(', ')}`];
      })
    ];
  }
  if (schema.type === 'array') {
    const list = value as unknown[];
    if (list.length < (schema.minItems ?? 0)) return [`${path} must have at least ${schema.minItems} element(s)`];
    return schema.items ? list.flatMap((one, index) => problems(one, schema.items!, `${path}[${index}]`)) : [];
  }
  if (typeof value === 'number') {
    if (schema.type === 'integer' && !Number.isInteger(value)) return [`${path} must be a whole number`];
    if (value < (schema.minimum ?? -Infinity)) return [`${path} must be at least ${schema.minimum}`];
    if (value > (schema.maximum ?? Infinity)) return [`${path} must be at most ${schema.maximum}`];
    if (value <= (schema.exclusiveMinimum ?? -Infinity)) return [`${path} must be more than ${schema.exclusiveMinimum}`];
  }
  return [];
}
