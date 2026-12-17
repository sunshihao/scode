/** Tiny JSON Schema subset + validator for tool inputs (no runtime deps). */

export type JsonSchema = {
  type?: "object" | "string" | "number" | "integer" | "boolean" | "array";
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean;
  items?: JsonSchema;
  enum?: readonly unknown[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
};

export type ToolInputSchema = JsonSchema & {
  type: "object";
  properties?: Record<string, JsonSchema>;
};

export type ValidationResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; error: string };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function validateValue(
  schema: JsonSchema,
  value: unknown,
  where: string,
): string | null {
  if (schema.enum && !schema.enum.includes(value)) {
    return `${where}: must be one of ${schema.enum.map((v) => JSON.stringify(v)).join(", ")}`;
  }
  switch (schema.type) {
    case "string":
      if (typeof value !== "string") return `${where}: expected string`;
      if (schema.minLength !== undefined && value.length < schema.minLength)
        return `${where}: must be at least ${schema.minLength} character(s)`;
      if (schema.maxLength !== undefined && value.length > schema.maxLength)
        return `${where}: must be at most ${schema.maxLength} character(s)`;
      return null;
    case "number":
    case "integer":
      if (typeof value !== "number" || !Number.isFinite(value))
        return `${where}: expected ${schema.type}`;
      if (schema.type === "integer" && !Number.isInteger(value))
        return `${where}: expected integer`;
      if (schema.minimum !== undefined && value < schema.minimum)
        return `${where}: must be >= ${schema.minimum}`;
      if (schema.maximum !== undefined && value > schema.maximum)
        return `${where}: must be <= ${schema.maximum}`;
      return null;
    case "boolean":
      return typeof value === "boolean" ? null : `${where}: expected boolean`;
    case "array":
      if (!Array.isArray(value)) return `${where}: expected array`;
      if (schema.items) {
        for (let i = 0; i < value.length; i++) {
          const err = validateValue(schema.items, value[i], `${where}[${i}]`);
          if (err) return err;
        }
      }
      return null;
    case "object":
      if (!isPlainObject(value)) return `${where}: expected object`;
      return validateObject(schema, value, where);
    default:
      return null;
  }
}

function validateObject(
  schema: JsonSchema,
  value: Record<string, unknown>,
  where: string,
): string | null {
  const properties = schema.properties ?? {};
  for (const key of schema.required ?? []) {
    if (value[key] === undefined)
      return `${where === "input" ? "" : `${where}.`}${key}: required property is missing`;
  }
  for (const [key, propValue] of Object.entries(value)) {
    if (propValue === undefined) continue;
    const propSchema = properties[key];
    if (!propSchema) {
      if (schema.additionalProperties === false) {
        return `${where}.${key}: unknown property`;
      }
      continue;
    }
    const err = validateValue(propSchema, propValue, `${where}.${key}`);
    if (err) return err;
  }
  return null;
}

export function validateInput(
  schema: ToolInputSchema,
  input: unknown,
): ValidationResult {
  if (!isPlainObject(input)) {
    return { ok: false, error: "input: expected a JSON object" };
  }
  const error = validateObject(schema, input, "input");
  if (error) return { ok: false, error };
  return { ok: true, value: input };
}
