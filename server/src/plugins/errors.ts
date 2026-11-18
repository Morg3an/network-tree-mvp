import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Access } from "./access.js";

/** An error whose status, code and message are safe to show the client. */
export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly headers: Readonly<Record<string, string>> = {},
    readonly retryable = false,
    /** Extra client-safe fields for the error body (e.g. validation issue paths). */
    readonly extra: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = "HttpError";
  }
}

declare module "fastify" {
  interface FastifyContextConfig {
    access?: Access;
  }
}

interface Mapped {
  status: number;
  code: string;
  message: string;
  retryable?: boolean;
}

const NOT_FOUND: Mapped = { status: 404, code: "not_found", message: "Not found" };

/**
 * SQLSTATE → HTTP (plan §3). Only 22023 passes the database message through:
 * RPCs raise it with text written for end users. Everything else gets a
 * fixed message; DB text, constraint names and stack traces go to logs only.
 */
export function mapSqlState(sqlstate: string, dbMessage: string, adminRoute: boolean): Mapped | undefined {
  switch (sqlstate) {
    case "42501":
      return adminRoute ? NOT_FOUND : { status: 403, code: "forbidden", message: "You are not allowed to do that" };
    case "22023":
      return { status: 422, code: "invalid_request", message: dbMessage };
    case "23514":
    case "22P02":
      return { status: 422, code: "invalid_request", message: "The request failed validation" };
    case "23505":
      return { status: 409, code: "conflict", message: "This conflicts with an existing record" };
    case "23001":
      return { status: 409, code: "conflict", message: "This action is not allowed in the record's current state" };
    case "P0002":
      return NOT_FOUND;
    case "40001":
    case "40P01":
      return { status: 409, code: "retry", message: "Please try again", retryable: true };
    case "57014":
      return { status: 503, code: "timeout", message: "The request took too long", retryable: true };
    default:
      return undefined;
  }
}

function isPgError(err: unknown): err is { code: string; message: string } {
  return (
    typeof err === "object" &&
    err !== null &&
    typeof (err as { code?: unknown }).code === "string" &&
    /^[0-9A-Z]{5}$/.test((err as { code: string }).code)
  );
}

/** Drizzle wraps driver errors; the SQLSTATE lives on `cause`. */
function pgErrorOf(err: unknown): { code: string; message: string } | undefined {
  if (isPgError(err)) return err;
  const cause = (err as { cause?: unknown } | null)?.cause;
  return isPgError(cause) ? cause : undefined;
}

/** SQLSTATE of a (possibly Drizzle-wrapped) driver error, else undefined. */
export function sqlStateOf(err: unknown): string | undefined {
  return pgErrorOf(err)?.code;
}

function send(
  req: FastifyRequest,
  reply: FastifyReply,
  status: number,
  body: { code: string; message: string; retryable?: boolean } & Record<string, unknown>,
  headers: Readonly<Record<string, string>> = {},
) {
  req.errorCode = body.code;
  return reply
    .code(status)
    .headers(headers)
    .send({ error: { ...body, request_id: req.id } });
}

export function registerErrorHandling(app: FastifyInstance): void {
  app.setNotFoundHandler((req, reply) => {
    void send(req, reply, 404, { code: "not_found", message: "Not found" });
  });

  app.setErrorHandler((err: FastifyError | Error, req: FastifyRequest, reply: FastifyReply) => {
    const adminRoute = req.routeOptions.config.access === "admin";

    if (err instanceof HttpError) {
      if (err.statusCode >= 500) req.log.error({ err }, "request failed");
      // Admin routes never reveal themselves to non-admins.
      // Same body as the not-found handler, field for field.
      if (adminRoute && err.statusCode === 403) {
        return send(req, reply, 404, { code: NOT_FOUND.code, message: NOT_FOUND.message });
      }
      return send(
        req,
        reply,
        err.statusCode,
        { code: err.code, message: err.message, ...err.extra, ...(err.retryable ? { retryable: true } : {}) },
        err.headers,
      );
    }

    const pgErr = pgErrorOf(err);
    if (pgErr) {
      const mapped = mapSqlState(pgErr.code, pgErr.message, adminRoute);
      if (mapped) {
        req.log.info({ sqlstate: pgErr.code, dbMessage: pgErr.message }, "db error mapped");
        return send(req, reply, mapped.status, {
          code: mapped.code,
          message: mapped.message,
          ...(mapped.retryable ? { retryable: true } : {}),
        });
      }
    }

    // Fastify's own client errors (body too large, bad JSON, unsupported media type).
    const fe = err as FastifyError;
    if (typeof fe.statusCode === "number" && fe.statusCode >= 400 && fe.statusCode < 500) {
      const code = fe.statusCode === 413 ? "payload_too_large" : fe.statusCode === 415 ? "unsupported_media_type" : "bad_request";
      const message =
        fe.statusCode === 413 ? "Request body too large" : fe.statusCode === 415 ? "Unsupported content type" : "Bad request";
      return send(req, reply, fe.statusCode, { code, message });
    }

    req.log.error({ err }, "unhandled error");
    return send(req, reply, 500, { code: "internal", message: "Something went wrong" });
  });
}
