import { z } from "zod";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Access } from "../plugins/access.js";
import type { BucketName } from "../plugins/rate-limit.js";
import { HttpError } from "../plugins/errors.js";

type Infer<S> = S extends z.ZodType ? z.output<S> : undefined;

export interface RouteDef<
  P extends z.ZodType | undefined,
  Q extends z.ZodType | undefined,
  B extends z.ZodType | undefined,
  R extends z.ZodType,
> {
  method: "GET" | "POST" | "PUT" | "DELETE";
  url: string;
  summary: string;
  tag: string;
  access: Access;
  buckets?: readonly BucketName[];
  params?: P;
  query?: Q;
  body?: B;
  /** Contract for `data`. Responses are validated before they leave (drift → 500, logged). */
  response: R;
  successStatus?: 200 | 201 | 202;
  /**
   * `required`: the request must carry an `Idempotency-Key` header (8–255
   * visible ASCII characters; 400 `idempotency_key_required` otherwise). The
   * handler receives it as `idempotencyKey` and must run its write through
   * `idempotent()` (plugins/idempotency.ts). Money routes only.
   */
  idempotencyKey?: "required";
  handler: (ctx: {
    req: FastifyRequest;
    reply: FastifyReply;
    params: Infer<P>;
    query: Infer<Q>;
    body: Infer<B>;
    /** Set when `idempotencyKey: "required"`. */
    idempotencyKey: string;
  }) => Promise<z.input<R>>;
}

export interface RouteDoc {
  method: string;
  url: string;
  summary: string;
  tag: string;
  access: Access;
  buckets: readonly BucketName[];
  params?: z.ZodType;
  query?: z.ZodType;
  body?: z.ZodType;
  response: z.ZodType;
  successStatus: number;
  idempotencyKey?: "required";
}

const docsByApp = new WeakMap<FastifyInstance, RouteDoc[]>();

export function routeDocs(app: FastifyInstance): readonly RouteDoc[] {
  return docsByApp.get(app) ?? [];
}

/**
 * Documents a route that is not registered through defineRoute (e.g. the
 * raw-body webhook routes, which live in an encapsulated Fastify scope with
 * their own content-type parser). `app` is the root instance that serves
 * /v1/openapi.json.
 */
export function addRouteDoc(app: FastifyInstance, doc: RouteDoc): void {
  const docs = docsByApp.get(app) ?? [];
  docsByApp.set(app, docs);
  docs.push(doc);
}

function parseInput<S extends z.ZodType | undefined>(schema: S, value: unknown, where: string): Infer<S> {
  if (!schema) return undefined as Infer<S>;
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new HttpError(400, "invalid_request", `Invalid ${where}`, {}, false, {
      issues: result.error.issues.map((i) => ({ path: [where, ...i.path.map(String)].join("."), message: i.message })),
    });
  }
  return result.data as Infer<S>;
}

/** Same character set and length as gateway_idempotency_key.key (CHECK in SQL). */
export const IDEMPOTENCY_KEY_RE = /^[!-~]{8,255}$/;

function requireIdempotencyKey(req: FastifyRequest): string {
  const raw = req.headers["idempotency-key"];
  if (typeof raw !== "string" || !IDEMPOTENCY_KEY_RE.test(raw)) {
    throw new HttpError(
      400,
      "idempotency_key_required",
      "An Idempotency-Key header of 8-255 visible ASCII characters is required (a UUID per logical request)",
    );
  }
  return raw;
}

/** Registers a validated, documented /v1 route. */
export function defineRoute<
  P extends z.ZodType | undefined = undefined,
  Q extends z.ZodType | undefined = undefined,
  B extends z.ZodType | undefined = undefined,
  R extends z.ZodType = z.ZodType,
>(app: FastifyInstance, def: RouteDef<P, Q, B, R>): void {
  const docs = docsByApp.get(app) ?? [];
  docsByApp.set(app, docs);
  docs.push({
    method: def.method,
    url: def.url,
    summary: def.summary,
    tag: def.tag,
    access: def.access,
    buckets: def.buckets ?? [],
    ...(def.params ? { params: def.params } : {}),
    ...(def.query ? { query: def.query } : {}),
    ...(def.body ? { body: def.body } : {}),
    response: def.response,
    successStatus: def.successStatus ?? 200,
    ...(def.idempotencyKey ? { idempotencyKey: def.idempotencyKey } : {}),
  });

  app.route({
    method: def.method,
    url: def.url,
    config: { access: def.access, ...(def.buckets ? { buckets: def.buckets } : {}) },
    handler: async (req, reply) => {
      const params = parseInput<P>(def.params as P, req.params, "params");
      const query = parseInput<Q>(def.query as Q, req.query, "query");
      const body = parseInput<B>(def.body as B, req.body, "body");
      const idempotencyKey = def.idempotencyKey ? requireIdempotencyKey(req) : "";
      const result = await def.handler({ req, reply, params, query, body, idempotencyKey });
      const out = def.response.safeParse(result);
      if (!out.success) {
        req.log.error({ issues: out.error.issues.slice(0, 5), route: def.url }, "response contract violation");
        throw new HttpError(500, "internal", "Something went wrong");
      }
      void reply.code(def.successStatus ?? 200);
      return { data: out.data };
    },
  });
}
