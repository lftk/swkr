import type {
  AiArraySchema,
  AiBooleanSchema,
  AiEnumSchema,
  AiNumberSchema,
  AiObjectSchema,
  AiSchemaBuilder,
  AiSchemaNode,
  AiSchemaShape,
  AiStringSchema,
} from "../sdk/index.ts";

export const SCHEMA_SPEC = Symbol.for("swkr.ai.schemaSpec");

export type SchemaSpec =
  | { kind: "string"; min?: number; max?: number; optional: boolean; description?: string }
  | {
      kind: "number" | "int";
      min?: number;
      max?: number;
      optional: boolean;
      description?: string;
    }
  | { kind: "boolean"; optional: boolean; description?: string }
  | { kind: "enum"; values: readonly [string, ...string[]]; optional: boolean; description?: string }
  | {
      kind: "array";
      item: SchemaSpec;
      min?: number;
      max?: number;
      optional: boolean;
      description?: string;
    }
  | {
      kind: "object";
      shape: Record<string, SchemaSpec>;
      optional: boolean;
      description?: string;
    };

export interface InternalSchemaNode {
  readonly [SCHEMA_SPEC]: SchemaSpec;
}

export function isSchemaNode(value: unknown): value is InternalSchemaNode {
  return typeof value === "object" && value !== null && SCHEMA_SPEC in value;
}

function wrapString<Opt extends boolean>(spec: Extract<SchemaSpec, { kind: "string" }>): AiStringSchema<Opt> {
  const node: AiStringSchema<Opt> & InternalSchemaNode = {
    [SCHEMA_SPEC]: spec,
    min(length: number) {
      return wrapString<Opt>({ ...spec, min: length });
    },
    max(length: number) {
      return wrapString<Opt>({ ...spec, max: length });
    },
    describe(description: string) {
      return wrapString<Opt>({ ...spec, description });
    },
    optional() {
      return wrapString<true>({ ...spec, optional: true });
    },
  };
  return node;
}

function wrapNumber<Opt extends boolean>(
  spec: Extract<SchemaSpec, { kind: "number" | "int" }>,
): AiNumberSchema<Opt> {
  const node: AiNumberSchema<Opt> & InternalSchemaNode = {
    [SCHEMA_SPEC]: spec,
    min(value: number) {
      return wrapNumber<Opt>({ ...spec, min: value });
    },
    max(value: number) {
      return wrapNumber<Opt>({ ...spec, max: value });
    },
    describe(description: string) {
      return wrapNumber<Opt>({ ...spec, description });
    },
    optional() {
      return wrapNumber<true>({ ...spec, optional: true });
    },
  };
  return node;
}

function wrapBoolean<Opt extends boolean>(
  spec: Extract<SchemaSpec, { kind: "boolean" }>,
): AiBooleanSchema<Opt> {
  const node: AiBooleanSchema<Opt> & InternalSchemaNode = {
    [SCHEMA_SPEC]: spec,
    describe(description: string) {
      return wrapBoolean<Opt>({ ...spec, description });
    },
    optional() {
      return wrapBoolean<true>({ ...spec, optional: true });
    },
  };
  return node;
}

function wrapEnum<T extends string, Opt extends boolean>(
  spec: Extract<SchemaSpec, { kind: "enum" }>,
): AiEnumSchema<T, Opt> {
  const node: AiEnumSchema<T, Opt> & InternalSchemaNode = {
    [SCHEMA_SPEC]: spec,
    describe(description: string) {
      return wrapEnum<T, Opt>({ ...spec, description });
    },
    optional() {
      return wrapEnum<T, true>({ ...spec, optional: true });
    },
  };
  return node;
}

function wrapArray<Item, Opt extends boolean>(
  spec: Extract<SchemaSpec, { kind: "array" }>,
): AiArraySchema<Item, Opt> {
  const node: AiArraySchema<Item, Opt> & InternalSchemaNode = {
    [SCHEMA_SPEC]: spec,
    min(length: number) {
      return wrapArray<Item, Opt>({ ...spec, min: length });
    },
    max(length: number) {
      return wrapArray<Item, Opt>({ ...spec, max: length });
    },
    describe(description: string) {
      return wrapArray<Item, Opt>({ ...spec, description });
    },
    optional() {
      return wrapArray<Item, true>({ ...spec, optional: true });
    },
  };
  return node;
}

function wrapObject<Shape extends AiSchemaShape, Opt extends boolean>(
  spec: Extract<SchemaSpec, { kind: "object" }>,
): AiObjectSchema<Shape, Opt> {
  const node: AiObjectSchema<Shape, Opt> & InternalSchemaNode = {
    [SCHEMA_SPEC]: spec,
    describe(description: string) {
      return wrapObject<Shape, Opt>({ ...spec, description });
    },
    optional() {
      return wrapObject<Shape, true>({ ...spec, optional: true });
    },
  };
  return node;
}

export function extractShapeSpecs(shape: AiSchemaShape): Record<string, SchemaSpec> {
  const out: Record<string, SchemaSpec> = {};
  for (const [key, field] of Object.entries(shape)) {
    if (!isSchemaNode(field)) {
      throw new Error(`Invalid schema field "${key}": expected a schema created from the builder.`);
    }
    out[key] = field[SCHEMA_SPEC];
  }
  return out;
}

export const aiSchemaBuilder: AiSchemaBuilder = {
  string() {
    return wrapString<false>({ kind: "string", optional: false });
  },
  number() {
    return wrapNumber<false>({ kind: "number", optional: false });
  },
  int() {
    return wrapNumber<false>({ kind: "int", optional: false });
  },
  boolean() {
    return wrapBoolean<false>({ kind: "boolean", optional: false });
  },
  enum<const Values extends readonly [string, ...string[]]>(values: Values) {
    if (!Array.isArray(values) || values.length === 0) {
      throw new Error("s.enum() requires a non-empty array of string values.");
    }
    return wrapEnum<Values[number], false>({ kind: "enum", values, optional: false });
  },
  array<Item extends AiSchemaNode<unknown, false>>(item: Item) {
    if (!isSchemaNode(item)) {
      throw new Error("s.array() requires an item schema created from the builder.");
    }
    return wrapArray({ kind: "array", item: item[SCHEMA_SPEC], optional: false });
  },
  object<Shape extends AiSchemaShape>(shape: Shape) {
    return wrapObject<Shape, false>({
      kind: "object",
      shape: extractShapeSpecs(shape),
      optional: false,
    });
  },
};
