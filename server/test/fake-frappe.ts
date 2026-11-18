import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * In-process stand-in for the Frappe REST API (/api/resource/<DocType>),
 * modelling the behaviours the worker depends on (verified against Frappe /
 * ERPNext v16 sources):
 *   - token auth; JSON envelopes {data: …}; errors {exc_type, …} with Frappe's
 *     status codes (403, 404, 417 validation, 409 duplicate name);
 *   - Unique custom fields (custom_cygnite_member_id on Lead/Contact,
 *     custom_cygnite_tracker_id on Opportunity) → 417 UniqueValidationError;
 *   - CRM Settings "Auto Creation of Contact": inserting a Lead creates a
 *     Contact linked to it (without our custom field);
 *   - optional "Set Only Once" on Contact.custom_cygnite_member_id → 417
 *     CannotChangeConstantError when an existing Contact is given a value;
 *   - Link validation for Opportunity (type, party, contact) → 417;
 *   - filters [field, op, value] and child filters ["Dynamic Link", field, op, value].
 * Fault injection: failNext() and loseResponseNext() (the write happens but
 * the client sees a 502 — "crash after create").
 */
export type Doc = Record<string, unknown>;

interface Fault {
  method?: string;
  doctype?: string;
  status: number;
  excType: string;
  times: number;
}

export interface FakeFrappe {
  url: string;
  apiKey: string;
  apiSecret: string;
  docs: Map<string, Map<string, Doc>>;
  log: Array<{ method: string; doctype: string; name?: string; status: number }>;
  options: {
    autoCreateContact: boolean;
    contactMemberIdSetOnce: boolean;
    contactStandingFields: boolean;
    opportunityTypes: Set<string>;
  };
  all(doctype: string): Doc[];
  seed(doctype: string, doc: Doc): Doc;
  failNext(f: Omit<Fault, "times"> & { times?: number }): void;
  loseResponseNext(method: string, doctype: string): void;
  count(method: string, doctype: string): number;
  close(): Promise<void>;
}

const UNIQUE: Record<string, string> = {
  Lead: "custom_cygnite_member_id",
  Contact: "custom_cygnite_member_id",
  Opportunity: "custom_cygnite_tracker_id",
};

export async function startFakeFrappe(): Promise<FakeFrappe> {
  const apiKey = "fakekey12345678";
  const apiSecret = "fakesecret12345";
  const docs = new Map<string, Map<string, Doc>>();
  const faults: Fault[] = [];
  const lost: Array<{ method: string; doctype: string }> = [];
  const log: FakeFrappe["log"] = [];
  let seq = 0;
  const site = Math.random().toString(36).slice(2, 7);
  let clock = Date.UTC(2026, 10, 6, 7, 0, 0);
  const options: FakeFrappe["options"] = {
    autoCreateContact: true,
    contactMemberIdSetOnce: false,
    contactStandingFields: true,
    opportunityTypes: new Set(["Qualified Referral", "Client Engagement", "Network Introduction", "Innovation Milestone"]),
  };

  const table = (dt: string) => {
    let t = docs.get(dt);
    if (!t) docs.set(dt, (t = new Map()));
    return t;
  };
  const modified = () => {
    clock += 1000;
    return new Date(clock).toISOString().replace("T", " ").replace("Z", "000");
  };
  const nextName = (dt: string, doc: Doc) => {
    seq += 1;
    if (dt === "Lead") return `CRM-LEAD-${site}-${String(seq).padStart(5, "0")}`;
    if (dt === "Opportunity") return `CRM-OPP-${site}-${String(seq).padStart(5, "0")}`;
    if (dt === "Contact") {
      // Real Frappe names are unique per site for its lifetime; the local DB
      // outlives each fake instance, so names carry an instance tag.
      const base = `${[doc["first_name"], doc["last_name"]].filter(Boolean).join(" ") || "Contact"} ${site}`;
      let name = base;
      for (let i = 1; table("Contact").has(name); i++) name = `${base}-${i}`;
      return name;
    }
    return `${dt}-${seq}`;
  };

  class FrappeErr {
    constructor(
      readonly status: number,
      readonly excType: string,
    ) {}
  }

  const checkUnique = (dt: string, doc: Doc, selfName?: string) => {
    const field = UNIQUE[dt];
    const value = field ? doc[field] : undefined;
    if (!field || value === undefined || value === null || value === "") return;
    for (const [name, other] of table(dt)) {
      if (name !== selfName && other[field] === value) throw new FrappeErr(417, "UniqueValidationError");
    }
  };

  const insert = (dt: string, input: Doc, validateLinks = true): Doc => {
    checkUnique(dt, input);
    if (dt === "Opportunity" && validateLinks) {
      if (!options.opportunityTypes.has(String(input["opportunity_type"]))) throw new FrappeErr(417, "LinkValidationError");
      if (!table("Lead").has(String(input["party_name"]))) throw new FrappeErr(417, "LinkValidationError");
      if (input["contact_person"] && !table("Contact").has(String(input["contact_person"]))) {
        throw new FrappeErr(417, "LinkValidationError");
      }
    }
    if (dt === "Lead" && !input["first_name"]) throw new FrappeErr(417, "MandatoryError");
    const name = nextName(dt, input);
    const doc: Doc = { ...input, name, doctype: dt, modified: modified() };
    if (dt === "Contact") {
      doc["email_ids"] ??= [];
      doc["links"] ??= [];
      doc["custom_cygnite_member_id"] ??= null;
      if (options.contactStandingFields) {
        // No default: a new Contact on the real site has both fields empty (null).
        doc["custom_standing_score"] ??= null;
        doc["custom_rating_badge"] ??= null;
      }
    }
    if (dt === "Opportunity") doc["status"] ??= "Open";
    table(dt).set(name, doc);
    if (dt === "Lead" && options.autoCreateContact) {
      insert("Contact", {
        first_name: input["first_name"],
        last_name: input["last_name"],
        links: [{ link_doctype: "Lead", link_name: name }],
      });
    }
    return doc;
  };

  const update = (dt: string, name: string, patch: Doc): Doc => {
    const doc = table(dt).get(name);
    if (!doc) throw new FrappeErr(404, "DoesNotExistError");
    checkUnique(dt, { ...doc, ...patch }, name);
    if (
      dt === "Contact" &&
      options.contactMemberIdSetOnce &&
      "custom_cygnite_member_id" in patch &&
      patch["custom_cygnite_member_id"] !== doc["custom_cygnite_member_id"]
    ) {
      throw new FrappeErr(417, "CannotChangeConstantError");
    }
    Object.assign(doc, patch, { modified: modified() });
    return doc;
  };

  const matches = (doc: Doc, filter: unknown[]): boolean => {
    let field: string;
    let op: string;
    let value: unknown;
    let values: unknown[];
    if (filter.length === 4) {
      const [child, f, o, v] = filter as [string, string, string, unknown];
      if (child !== "Dynamic Link") throw new FrappeErr(417, "DataError");
      const links = (doc["links"] as Doc[] | undefined) ?? [];
      return links.some((l) => compare(l[f], o, v));
    }
    [field, op, value] = filter as [string, string, unknown];
    values = [doc[field]];
    return values.some((x) => compare(x, op, value));
  };
  const compare = (a: unknown, op: string, b: unknown) => {
    if (op === "=") return a === b;
    if (op === ">=") return String(a) >= String(b);
    if (op === ">") return String(a) > String(b);
    throw new FrappeErr(417, "DataError");
  };

  const list = (dt: string, q: URLSearchParams): Doc[] => {
    const fields = JSON.parse(q.get("fields") ?? '["name"]') as string[];
    // Real Frappe answers 417 DataError for a field the doctype does not have.
    if (dt === "Contact" && !options.contactStandingFields && fields.some((f) => f === "custom_standing_score" || f === "custom_rating_badge")) {
      throw new FrappeErr(417, "DataError");
    }
    const filters = JSON.parse(q.get("filters") ?? "[]") as unknown[][];
    const limit = Number(q.get("limit_page_length") ?? 20);
    const order = q.get("order_by") ?? "modified desc";
    let rows = [...table(dt).values()].filter((d) => filters.every((f) => matches(d, f)));
    const [ofield, dir] = order.split(" ") as [string, string];
    rows.sort((a, b) => (String(a[ofield]) < String(b[ofield]) ? -1 : String(a[ofield]) > String(b[ofield]) ? 1 : 0));
    if (dir === "desc") rows.reverse();
    rows = rows.slice(0, limit);
    return rows.map((d) => Object.fromEntries(fields.map((f) => [f, d[f] ?? null])));
  };

  const readBody = (req: IncomingMessage) =>
    new Promise<Doc>((resolve, reject) => {
      let s = "";
      req.on("data", (c: Buffer) => (s += c.toString("utf8")));
      req.on("end", () => {
        try {
          resolve(s ? (JSON.parse(s) as Doc) : {});
        } catch (e) {
          reject(e);
        }
      });
    });

  const reply = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://fake");
    const m = /^\/api\/resource\/([^/]+)(?:\/(.+))?$/.exec(url.pathname);
    const method = req.method ?? "GET";
    const doctype = m ? decodeURIComponent(m[1]!) : "";
    const name = m?.[2] ? decodeURIComponent(m[2]) : undefined;
    const record = (status: number) => log.push({ method, doctype, ...(name ? { name } : {}), status });
    try {
      if (req.headers.authorization !== `token ${apiKey}:${apiSecret}`) {
        record(401);
        return reply(res, 401, { exc_type: "AuthenticationError" });
      }
      if (!m) {
        record(404);
        return reply(res, 404, { exc_type: "DoesNotExistError" });
      }
      const fault = faults.find((f) => (!f.method || f.method === method) && (!f.doctype || f.doctype === doctype));
      if (fault) {
        fault.times -= 1;
        if (fault.times <= 0) faults.splice(faults.indexOf(fault), 1);
        record(fault.status);
        return reply(res, fault.status, { exc_type: fault.excType, exception: "injected" });
      }
      let out: unknown;
      if (method === "GET" && name) {
        const doc = table(doctype).get(name);
        if (!doc) throw new FrappeErr(404, "DoesNotExistError");
        // Frappe v16 omits null-valued fields from a single-document GET (seen live 2026-11-11).
        out = Object.fromEntries(Object.entries(doc).filter(([, v]) => v !== null && v !== undefined));
      } else if (method === "GET") {
        out = list(doctype, url.searchParams);
      } else if (method === "POST" && !name) {
        out = insert(doctype, await readBody(req));
      } else if (method === "PUT" && name) {
        out = update(doctype, name, await readBody(req));
      } else {
        throw new FrappeErr(405, "MethodNotAllowed");
      }
      const loseIdx = lost.findIndex((l) => l.method === method && l.doctype === doctype);
      if (loseIdx >= 0) {
        lost.splice(loseIdx, 1);
        record(502);
        return reply(res, 502, { exc_type: "BadGateway" });
      }
      record(200);
      return reply(res, 200, { data: out });
    } catch (err) {
      if (err instanceof FrappeErr) {
        record(err.status);
        return reply(res, err.status, { exc_type: err.excType, exception: `frappe.exceptions.${err.excType}` });
      }
      record(500);
      return reply(res, 500, { exc_type: "InternalError" });
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    apiKey,
    apiSecret,
    docs,
    log,
    options,
    all: (dt) => [...table(dt).values()],
    // Staff-entered data: written as-is, no Link validation.
    seed: (dt, doc) => insert(dt, doc, false),
    failNext: (f) => faults.push({ times: 1, ...f }),
    loseResponseNext: (method, doctype) => lost.push({ method, doctype }),
    count: (method, doctype) => log.filter((l) => l.method === method && l.doctype === doctype && l.status === 200).length,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
