import { z } from "zod";
import type { RouteDoc } from "./route.js";

/**
 * OpenAPI 3.1 document generated from the route registry (zod →
 * JSON Schema 2020-12). This is the contract the frontend mocks will be
 * tested against in Phase 5 (risk R7).
 */
function jsonSchema(schema: z.ZodType, io: "input" | "output"): Record<string, unknown> {
  const { $schema: _drop, ...rest } = z.toJSONSchema(schema, { io, unrepresentable: "any" }) as Record<string, unknown>;
  return rest;
}

function parameters(schema: z.ZodType | undefined, where: "path" | "query"): unknown[] {
  if (!(schema instanceof z.ZodObject)) return [];
  return Object.entries(schema.shape as Record<string, z.ZodType>).map(([name, field]) => ({
    name,
    in: where,
    required: where === "path" || !field.safeParse(undefined).success,
    schema: jsonSchema(field, "input"),
  }));
}

const errorEnvelope = {
  type: "object",
  required: ["error"],
  properties: {
    error: {
      type: "object",
      required: ["code", "message", "request_id"],
      properties: {
        code: { type: "string" },
        message: { type: "string" },
        request_id: { type: "string", format: "uuid" },
        retryable: { type: "boolean" },
        issues: {
          type: "array",
          items: { type: "object", properties: { path: { type: "string" }, message: { type: "string" } } },
        },
      },
    },
  },
};

export function buildOpenApi(docs: readonly RouteDoc[], version = "0.2.0"): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const d of docs) {
    const path = d.url.replace(/:([A-Za-z_]+)/g, "{$1}");
    const op: Record<string, unknown> = {
      summary: d.summary,
      tags: [d.tag],
      operationId: `${d.method.toLowerCase()}${path.replace(/[{}]/g, "").replace(/[^A-Za-z0-9]+(.)?/g, (_, c: string | undefined) => (c ? c.toUpperCase() : ""))}`,
      security: d.access === "public" ? [] : [{ bearer: [] }],
      "x-access": d.access,
      "x-rate-limit-buckets": [...(d.access === "public" ? [] : ["user"]), ...d.buckets],
      ...(d.idempotencyKey ? { "x-idempotency-key": d.idempotencyKey } : {}),
      parameters: [
        ...parameters(d.params, "path"),
        ...parameters(d.query, "query"),
        ...(d.idempotencyKey
          ? [
              {
                name: "Idempotency-Key",
                in: "header",
                required: true,
                description: "Unique per logical request (UUID). Retries with the same key and body replay the first response (header Idempotent-Replayed: true) for 24 h; a different body → 422 idempotency_key_reuse.",
                schema: { type: "string", pattern: "^[!-~]{8,255}$" },
              },
            ]
          : []),
      ],
      responses: {
        [String(d.successStatus)]: {
          description: "Success",
          content: {
            "application/json": {
              schema: { type: "object", required: ["data"], properties: { data: jsonSchema(d.response, "output") } },
            },
          },
        },
        default: { description: "Error", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorEnvelope" } } } },
      },
    };
    if (d.body) {
      op["requestBody"] = { required: true, content: { "application/json": { schema: jsonSchema(d.body, "input") } } };
    }
    paths[path] = { ...(paths[path] ?? {}), [d.method.toLowerCase()]: op };
  }
  return {
    openapi: "3.1.0",
    info: { title: "Network Tree Gateway", version },
    servers: [{ url: "/" }],
    components: {
      securitySchemes: { bearer: { type: "http", scheme: "bearer", bearerFormat: "JWT (Supabase GoTrue, ES256/RS256)" } },
      schemas: { ErrorEnvelope: errorEnvelope },
    },
    paths,
  };
}
