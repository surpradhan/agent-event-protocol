const fs = require("fs");
const path = require("path");
const Ajv2020 = require("ajv/dist/2020");
const addFormats = require("ajv-formats");
const { CORE_EVENT_TYPES } = require("./coreEventTypes");

/**
 * Sanitize user input for safe inclusion in error messages.
 * Truncates to 100 chars and escapes JSON-special characters to prevent injection.
 *
 * @param {string} input
 * @returns {string}
 */
function sanitizeInput(input) {
  if (typeof input !== "string") return String(input || "");
  // Truncate to 100 characters
  let sanitized = input.slice(0, 100);
  // Escape JSON-special characters to prevent breaking out of strings
  sanitized = sanitized
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
  return sanitized;
}

function readJson(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  const sanitized = raw.replace(/^\uFEFF/, "");
  return JSON.parse(sanitized);
}

const SCHEMAS_DIR = path.join(__dirname, "..", "schemas");
const envelopeSchemaPath = path.join(SCHEMAS_DIR, "aep-envelope.schema.json");
const payloadSchemasDir = path.join(SCHEMAS_DIR, "payloads");

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);

const envelopeSchema = readJson(envelopeSchemaPath);
const validateEnvelopeSchema = ajv.compile(envelopeSchema);

// Build a registry of known payload schemas keyed by their $id URI.
// Schemas are loaded lazily on first reference to avoid startup cost.
const payloadSchemaCache = {};

function resolvePayloadSchema(schemaRef) {
  if (payloadSchemaCache[schemaRef]) {
    return payloadSchemaCache[schemaRef];
  }

  // 1. Try exact $id match among already-loaded schemas
  const existing = ajv.getSchema(schemaRef);
  if (existing) {
    payloadSchemaCache[schemaRef] = existing;
    return existing;
  }

  // 2. Try loading from the local schemas/payloads/ directory by convention.
  //    URI format: https://aep.dev/schemas/payloads/<filename>.schema.json
  //    or short-form: aep.payloads/<filename>
  if (!fs.existsSync(payloadSchemasDir)) {
    return null;
  }

  const normalizedRef = String(schemaRef).replace(/\\/g, "/");
  const uriBasename = normalizedRef.split("/").pop();
  if (!uriBasename || uriBasename === "." || uriBasename === ".." || uriBasename.includes("/") || uriBasename.includes("\\")) {
    return null;
  }
  const baseDir = path.resolve(payloadSchemasDir);
  const candidate = path.resolve(baseDir, uriBasename);
  if (!candidate.startsWith(baseDir + path.sep)) {
    return null;
  }

  if (!fs.existsSync(candidate)) {
    // Try adding .schema.json suffix if the ref doesn't end with it
    const withSuffix = candidate.endsWith(".schema.json")
      ? null
      : path.resolve(baseDir, uriBasename + ".schema.json");
    if (!withSuffix || !withSuffix.startsWith(baseDir + path.sep) || !fs.existsSync(withSuffix)) {
      return null;
    }
  }

  const resolvedPath = fs.existsSync(candidate) ? candidate : path.resolve(baseDir, uriBasename + ".schema.json");
  if (!resolvedPath.startsWith(baseDir + path.sep)) {
    return null;
  }

  try {
    const schema = readJson(resolvedPath);
    const validate = ajv.compile(schema);
    payloadSchemaCache[schemaRef] = validate;
    return validate;
  } catch (_) {
    return null;
  }
}

function validateEvent(event) {
  const schemaOk = validateEnvelopeSchema(event);
  const typeOk = CORE_EVENT_TYPES.includes(event?.type);

  const errors = [];

  if (!schemaOk) {
    errors.push(...(validateEnvelopeSchema.errors || []).map((e) => `${e.instancePath || "/"} ${e.message}`));
  }

  if (!typeOk) {
    errors.push(`type must be one of core v0.2 types; received '${sanitizeInput(event?.type)}'`);
  }

  // Payload schema validation: if payload carries a $schema reference, validate against it.
  const payloadSchemaRef = event?.payload?.$schema;
  if (payloadSchemaRef) {
    const validatePayload = resolvePayloadSchema(payloadSchemaRef);
    if (validatePayload) {
      const payloadOk = validatePayload(event.payload);
      if (!payloadOk) {
        errors.push(
          ...(validatePayload.errors || []).map(
            (e) => `payload${e.instancePath || ""} ${e.message} (from $schema: ${sanitizeInput(payloadSchemaRef)})`
          )
        );
      }
    } else {
      // Unknown schema reference — warn but do not fail (accept-any fallback preserved)
      errors.push(
        `[warn] payload.$schema '${sanitizeInput(payloadSchemaRef)}' could not be resolved; payload accepted as-is`
      );
    }
  }

  const valid =
    schemaOk &&
    typeOk &&
    errors.filter((e) => !e.startsWith("[warn]")).length === 0;

  return { valid, errors };
}

module.exports = { validateEvent, CORE_EVENT_TYPES, sanitizeInput };
