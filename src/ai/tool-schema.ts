import { asSchema, type FlexibleSchema } from "ai";
import { z } from "zod";
import type {
  AiJsonSchema,
  AiSchemaShape,
  AiStandardSchema,
  AiToolInputSchema,
} from "../sdk/index.ts";
import {
  aiSchemaBuilder,
  extractShapeSpecs,
  isSchemaNode,
  SCHEMA_SPEC,
  type SchemaSpec,
} from "./schema-builder.ts";
import { createValidatedJsonSchema } from "./schema-validator.ts";

export { aiSchemaBuilder };

function isStandardSchema(value: unknown): value is AiStandardSchema<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    "~standard" in value &&
    typeof (value as { "~standard"?: unknown })["~standard"] === "object" &&
    (value as { "~standard"?: unknown })["~standard"] !== null
  );
}

function isSchemaShapeObject(value: unknown): value is AiSchemaShape {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entries = Object.values(value);
  return entries.length > 0 && entries.every((v) => isSchemaNode(v));
}

function compileSpecToZod(spec: SchemaSpec): z.ZodType {
  let schema: z.ZodType;
  switch (spec.kind) {
    case "string": {
      let s = z.string();
      if (spec.min !== undefined) s = s.min(spec.min);
      if (spec.max !== undefined) s = s.max(spec.max);
      schema = s;
      break;
    }
    case "number":
    case "int": {
      let n = spec.kind === "int" ? z.number().int() : z.number();
      if (spec.min !== undefined) n = n.min(spec.min);
      if (spec.max !== undefined) n = n.max(spec.max);
      schema = n;
      break;
    }
    case "boolean":
      schema = z.boolean();
      break;
    case "enum":
      schema = z.enum(spec.values);
      break;
    case "array": {
      let a = z.array(compileSpecToZod(spec.item));
      if (spec.min !== undefined) a = a.min(spec.min);
      if (spec.max !== undefined) a = a.max(spec.max);
      schema = a;
      break;
    }
    case "object": {
      const shape: Record<string, z.ZodType> = {};
      for (const [k, v] of Object.entries(spec.shape)) {
        shape[k] = compileSpecToZod(v);
      }
      schema = z.object(shape).strict();
      break;
    }
  }
  if (spec.description !== undefined) {
    schema = schema.describe(spec.description);
  }
  if (spec.optional) {
    schema = schema.optional();
  }
  return schema;
}

export function resolveToolInputSchema(
  input: AiToolInputSchema<any> | undefined,
): FlexibleSchema<unknown> {
  if (input === undefined) {
    return z.object({}).strict();
  }

  if (typeof input === "function") {
    const built = input(aiSchemaBuilder);
    if (isSchemaNode(built)) {
      return compileSpecToZod(built[SCHEMA_SPEC]);
    }
    if (!built || typeof built !== "object" || Array.isArray(built)) {
      throw new Error("Tool input builder must return an object shape or s.object(...).");
    }
    return compileSpecToZod({
      kind: "object",
      shape: extractShapeSpecs(built as AiSchemaShape),
      optional: false,
    });
  }

  if (isSchemaNode(input)) {
    return compileSpecToZod(input[SCHEMA_SPEC]);
  }

  if (isSchemaShapeObject(input)) {
    return compileSpecToZod({
      kind: "object",
      shape: extractShapeSpecs(input),
      optional: false,
    });
  }

  if (isStandardSchema(input)) {
    const std = input["~standard"] as { jsonSchema?: unknown };
    if (!std.jsonSchema) {
      throw new Error(
        "Standard Schema passed to tool input must implement StandardJSONSchemaV1 (~standard.jsonSchema), such as Zod v4.",
      );
    }
    return asSchema(input as unknown as FlexibleSchema<unknown>);
  }

  return createValidatedJsonSchema<unknown>(input as AiJsonSchema);
}
