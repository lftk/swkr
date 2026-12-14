import { jsonSchema, type JSONSchema7 } from "ai";
import Ajv, { type ValidateFunction } from "ajv";
import Ajv2020 from "ajv/dist/2020.js";
import type { AiJsonSchema } from "../sdk/index.ts";

const MAX_SCHEMA_BYTES = 128 * 1024;
const MAX_SCHEMA_DEPTH = 24;
const MAX_VALIDATOR_CACHE = 128;

const CANONICAL_DRAFT_07 = "http://json-schema.org/draft-07/schema#";
const CANONICAL_DRAFT_2020_12 = "https://json-schema.org/draft/2020-12/schema";

const DRAFT_07_URIS = new Set([
  "http://json-schema.org/draft-07/schema",
  "http://json-schema.org/draft-07/schema#",
  "https://json-schema.org/draft-07/schema",
  "https://json-schema.org/draft-07/schema#",
]);

const DRAFT_2020_12_URIS = new Set([
  "https://json-schema.org/draft/2020-12/schema",
  "https://json-schema.org/draft/2020-12/schema#",
  "http://json-schema.org/draft/2020-12/schema",
  "http://json-schema.org/draft/2020-12/schema#",
]);

interface CachedValidatorEntry {
  validate: ValidateFunction;
  draft: "draft-07" | "2020-12";
  schemaId?: string;
}

let draft07Ajv: Ajv | null = null;
let draft2020Ajv: Ajv2020 | null = null;

function getAjv(draft: "draft-07" | "2020-12"): Ajv | Ajv2020 {
  if (draft === "draft-07") {
    if (!draft07Ajv) {
      draft07Ajv = new Ajv({
        strict: true,
        coerceTypes: false,
        useDefaults: false,
        removeAdditional: false,
        allErrors: true,
      });
    }
    return draft07Ajv;
  }
  if (!draft2020Ajv) {
    draft2020Ajv = new Ajv2020({
      strict: true,
      coerceTypes: false,
      useDefaults: false,
      removeAdditional: false,
      allErrors: true,
    });
  }
  return draft2020Ajv;
}

const validatorCache = new Map<string, CachedValidatorEntry>();

function inspectSchemaNode(node: unknown, depth: number): void {
  if (depth > MAX_SCHEMA_DEPTH) {
    throw new Error(`JSON Schema exceeds maximum nesting depth (${MAX_SCHEMA_DEPTH})`);
  }
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) inspectSchemaNode(item, depth + 1);
    return;
  }
  const obj = node as Record<string, unknown>;
  if ("$async" in obj) {
    throw new Error("Async JSON Schemas ($async) are not supported");
  }
  if (typeof obj.$ref === "string") {
    const trimmedRef = obj.$ref.trim();
    if (!trimmedRef.startsWith("#")) {
      throw new Error(
        `External or non-local JSON Schema $ref is not allowed: "${obj.$ref}". Only internal "#..." references are supported.`,
      );
    }
  }
  if (typeof obj.format === "string") {
    throw new Error(
      `JSON Schema "format" keyword ("${obj.format}") is not supported in strict validator; use "pattern" or explicit constraints instead.`,
    );
  }
  for (const value of Object.values(obj)) {
    inspectSchemaNode(value, depth + 1);
  }
}

export function compileJsonSchemaValidator(schema: AiJsonSchema): ValidateFunction {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    throw new Error("JSON Schema must be a plain object");
  }

  let serialized: string;
  try {
    serialized = JSON.stringify(schema);
  } catch (err) {
    throw new Error(
      `JSON Schema must be JSON-serializable: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (Buffer.byteLength(serialized, "utf8") > MAX_SCHEMA_BYTES) {
    throw new Error(`JSON Schema exceeds maximum size (${MAX_SCHEMA_BYTES} bytes)`);
  }

  inspectSchemaNode(schema, 0);

  const cached = validatorCache.get(serialized);
  if (cached) {
    validatorCache.delete(serialized);
    validatorCache.set(serialized, cached);
    return cached.validate;
  }

  const declaredDraft = typeof schema.$schema === "string" ? schema.$schema.trim() : undefined;
  let draft: "draft-07" | "2020-12";
  let canonicalMeta: string;
  if (!declaredDraft || DRAFT_07_URIS.has(declaredDraft)) {
    draft = "draft-07";
    canonicalMeta = CANONICAL_DRAFT_07;
  } else if (DRAFT_2020_12_URIS.has(declaredDraft)) {
    draft = "2020-12";
    canonicalMeta = CANONICAL_DRAFT_2020_12;
  } else {
    throw new Error(
      `Unsupported JSON Schema $schema "${declaredDraft}". Supported drafts: Draft-07 (default) and Draft 2020-12.`,
    );
  }

  const cloned = structuredClone(schema) as Record<string, unknown>;
  if (declaredDraft) {
    cloned.$schema = canonicalMeta;
  }
  const schemaId = typeof cloned.$id === "string" ? cloned.$id : undefined;

  const ajvInstance = getAjv(draft);
  const normalizedSchemaId = schemaId ? schemaId.trim().replace(/#$/, "") : undefined;
  const isProtectedMetaUri = (uri: string): boolean => {
    const trimmed = uri.trim();
    const noHash = trimmed.replace(/#$/, "");
    return (
      DRAFT_07_URIS.has(trimmed) ||
      DRAFT_07_URIS.has(noHash) ||
      DRAFT_07_URIS.has(`${noHash}#`) ||
      DRAFT_2020_12_URIS.has(trimmed) ||
      DRAFT_2020_12_URIS.has(noHash) ||
      DRAFT_2020_12_URIS.has(`${noHash}#`) ||
      noHash.startsWith("https://json-schema.org/draft/") ||
      noHash.startsWith("http://json-schema.org/draft/") ||
      noHash.startsWith("http://json-schema.org/draft-07/") ||
      noHash.startsWith("https://json-schema.org/draft-07/")
    );
  };

  // Snapshot existing Ajv schema & ref keys BEFORE compile so we ONLY ever remove keys added
  // by this compilation and NEVER touch built-in meta-schemas (even on nested $id collisions).
  const preExistingKeys = new Set<string>([
    ...Object.keys(ajvInstance.schemas),
    ...Object.keys(ajvInstance.refs),
  ]);

  if (
    normalizedSchemaId &&
    (isProtectedMetaUri(normalizedSchemaId) ||
      preExistingKeys.has(schemaId!) ||
      preExistingKeys.has(normalizedSchemaId))
  ) {
    throw new Error(
      `Invalid JSON Schema: $id "${schemaId}" conflicts with a built-in meta-schema URI.`,
    );
  }

  let compiled: ValidateFunction;
  try {
    compiled = ajvInstance.compile(cloned);
  } catch (err) {
    throw new Error(
      `Invalid JSON Schema: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    // Detach ONLY keys newly added by this compilation so our LRU cache owns lifetime
    // and built-in meta-schemas are strictly untouchable.
    const currentKeys = new Set<string>([
      ...Object.keys(ajvInstance.schemas),
      ...Object.keys(ajvInstance.refs),
    ]);
    for (const key of currentKeys) {
      if (preExistingKeys.has(key) || isProtectedMetaUri(key)) continue;
      try {
        ajvInstance.removeSchema(key);
      } catch {
        // ignore cleanup errors
      }
    }
  }

  if (validatorCache.size >= MAX_VALIDATOR_CACHE) {
    const oldestKey = validatorCache.keys().next().value;
    if (oldestKey !== undefined) {
      validatorCache.delete(oldestKey);
    }
  }
  validatorCache.set(serialized, { validate: compiled, draft, schemaId });
  return compiled;
}

export function formatAjvErrors(validate: ValidateFunction): string {
  const errors = validate.errors ?? [];
  if (errors.length === 0) return "value did not match JSON Schema";
  return errors
    .slice(0, 8)
    .map((e) => `${e.instancePath || "/"} ${e.message ?? "invalid"}`.trim())
    .join("; ");
}

export function createValidatedJsonSchema<T = unknown>(schema: AiJsonSchema) {
  const validateFn = compileJsonSchemaValidator(schema);
  return jsonSchema<T>(structuredClone(schema) as JSONSchema7, {
    validate: (value) => {
      const ok = validateFn(value);
      if (ok) {
        return { success: true, value: value as T };
      }
      return {
        success: false,
        error: new Error(`JSON Schema validation failed: ${formatAjvErrors(validateFn)}`),
      };
    },
  });
}
