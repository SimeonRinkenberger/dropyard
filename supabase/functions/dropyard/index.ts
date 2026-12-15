// Dropyard — check-in, photos and billing for a wood drop-off yard.
// One function serves the whole API under /functions/v1/dropyard/api/<action>.
// Every call is a POST with a JSON body; signed-in calls carry the session in x-dy-token.
// The data lives in the `dropyard` schema, which only this function can reach.

import postgres from "npm:postgres@3.4.5";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const BUCKET = "dropyard-photos";
const PUBLIC_BUCKET = "dropyard-public";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 2, idle_timeout: 20 });

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

// The yard's own answers. Anything saved on the Settings screen overrides these.
const DEFAULTS = {
  yardName: "Wood Drop Yard",
  address: "",
  phone: "",
  timezone: "America/Chicago",
  hours: {
    mon: ["08:00", "17:00"], tue: ["08:00", "17:00"], wed: ["08:00", "17:00"],
    thu: ["08:00", "17:00"], fri: ["08:00", "17:00"], sat: null, sun: null,
  } as Record<string, [string, string] | null>,
  enforceHours: true,
  closed: false,
  closedNote: "",
  loadTypes: [
    { id: "dump_trailer", name: "Dump trailer", priceCents: 5000 },
    { id: "semi", name: "Semi", priceCents: 10000 },
  ],
  materials: ["Logs", "Brush", "Firewood rounds"],
  refused: [
    "Wood chips", "Stumps", "Sawdust", "Treated lumber", "Painted wood",
    "Anything that can contain metal", "Metal of any kind", "Garbage",
  ],
  rules:
    "Straight wood only. No metal or garbage in any load. The yard is on camera. " +
    "If you are caught dumping anything that is not allowed, you will not be allowed to dump here again.",
  paymentLink: "",
  minPhotos: 1,
  maxPhotos: 6,
  // Customers billed on account may check in outside yard hours.
  accountAfterHours: true,
  logo: null as null | { path: string },
  terms: null as null | { version: string; at: string; files: { path: string; type: string }[] },
};
type Settings = typeof DEFAULTS;

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-dy-token",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Max-Age": "86400",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

class Fail extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}
const bad = (message: string, code = "invalid") => new Fail(400, code, message);

// ---------- small helpers ----------

const enc = new TextEncoder();
const b64 = (buf: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(buf as ArrayBuffer)));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function sha256hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", enc.encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function pbkdf2(secret: string, salt: Uint8Array, iterations: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256);
  return b64(bits);
}
async function hashSecret(secret: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iterations = 120000;
  return `pbkdf2$${iterations}$${b64(salt)}$${await pbkdf2(secret, salt, iterations)}`;
}
async function checkSecret(secret: string, stored: string | null): Promise<boolean> {
  if (!stored) return false;
  const [kind, iter, salt, hash] = stored.split("$");
  if (kind !== "pbkdf2") return false;
  const got = await pbkdf2(secret, unb64(salt), Number(iter));
  if (got.length !== hash.length) return false;
  let diff = 0;
  for (let i = 0; i < got.length; i++) diff |= got.charCodeAt(i) ^ hash.charCodeAt(i);
  return diff === 0;
}
function newToken(): string {
  return b64(crypto.getRandomValues(new Uint8Array(32))).replace(/[+/=]/g, (c) => ({ "+": "-", "/": "_", "=": "" }[c]!));
}

const str = (v: unknown, max = 200) => (typeof v === "string" ? v.trim().slice(0, max) : "");
function phoneDigits(v: unknown): string {
  let d = String(v ?? "").replace(/\D/g, "");
  if (d.length === 11 && d.startsWith("1")) d = d.slice(1);
  return d;
}
const validPin = (v: unknown) => typeof v === "string" && /^\d{4,8}$/.test(v);

// ---------- settings and yard hours ----------

async function loadSettings(): Promise<{ s: Settings; adminHash: string | null }> {
  const [row] = await sql`select data, admin_hash from dropyard.settings where id = 1`;
  return { s: { ...DEFAULTS, ...(row?.data ?? {}) }, adminHash: row?.admin_hash ?? null };
}

function yardStatus(s: Settings) {
  let day = "mon", hm = "00:00";
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: s.timezone, weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false,
    }).formatToParts(new Date());
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
    day = get("weekday").toLowerCase().slice(0, 3);
    hm = `${get("hour") === "24" ? "00" : get("hour")}:${get("minute")}`;
  } catch { /* bad timezone in settings: treat as midnight Monday rather than crash */ }
  const today = s.hours?.[day] ?? null;
  const inHours = !!today && hm >= today[0] && hm < today[1];
  return { open: !s.closed && inHours, closed: s.closed, closedNote: s.closedNote, day, today, now: hm };
}

const publicUrl = (path: string) => `${SUPABASE_URL}/storage/v1/object/public/${PUBLIC_BUCKET}/${path}`;
const needsTerms = (c: Record<string, any>, s: Settings) => !!s.terms && c.agreed_terms_version !== s.terms.version;

function publicConfig(s: Settings) {
  return {
    yardName: s.yardName, address: s.address, phone: s.phone, timezone: s.timezone, hours: s.hours,
    enforceHours: s.enforceHours, loadTypes: s.loadTypes, materials: s.materials, refused: s.refused,
    rules: s.rules, paymentLink: s.paymentLink, minPhotos: s.minPhotos, maxPhotos: s.maxPhotos,
    accountAfterHours: s.accountAfterHours,
    logoUrl: s.logo ? publicUrl(s.logo.path) : "",
    terms: s.terms
      ? {
        version: s.terms.version, at: s.terms.at,
        kind: s.terms.files[0]?.type === "application/pdf" ? "pdf" : "images",
        urls: s.terms.files.map((f) => publicUrl(f.path)),
      }
      : null,
    status: yardStatus(s),
  };
}

// ---------- sessions and sign-in throttling ----------

type Who = { kind: "admin" } | { kind: "customer"; c: Record<string, any> };

async function startSession(kind: "customer" | "admin", customerId: string | null): Promise<string> {
  const token = newToken();
  const days = kind === "admin" ? 30 : 180;
  await sql`insert into dropyard.sessions (token_hash, kind, customer_id, expires_at)
            values (${await sha256hex(token)}, ${kind}, ${customerId}, now() + make_interval(days => ${days}))`;
  return token;
}

async function whoIs(req: Request): Promise<Who | null> {
  const token = req.headers.get("x-dy-token") ?? "";
  if (token.length < 20) return null;
  const [sess] = await sql`select kind, customer_id from dropyard.sessions
                           where token_hash = ${await sha256hex(token)} and expires_at > now()`;
  if (!sess) return null;
  if (sess.kind === "admin") return { kind: "admin" };
  const [c] = await sql`select * from dropyard.customers where id = ${sess.customer_id}`;
  return c ? { kind: "customer", c } : null;
}
async function needCustomer(req: Request) {
  const who = await whoIs(req);
  if (who?.kind !== "customer") throw new Fail(401, "signin", "Please sign in again.");
  return who.c;
}
async function needAdmin(req: Request) {
  const who = await whoIs(req);
  if (who?.kind !== "admin") throw new Fail(401, "signin", "Please sign in again.");
}

async function throttle(key: string) {
  const [{ n }] = await sql`select count(*)::int as n from dropyard.login_attempts
                            where key = ${key} and at > now() - interval '15 minutes'`;
  if (n >= 8) throw new Fail(429, "locked", "Too many wrong tries. Wait 15 minutes and try again.");
}
const missed = (key: string) => sql`insert into dropyard.login_attempts (key) values (${key})`;
const cleared = (key: string) => sql`delete from dropyard.login_attempts where key = ${key}`;

// ---------- photos ----------

const storageHeaders = { authorization: `Bearer ${SERVICE_KEY}`, apikey: SERVICE_KEY };

async function uploadPhoto(path: string, bytes: Uint8Array, type: string, bucket = BUCKET) {
  const r = await fetch(`${SUPABASE_URL}/storage/v1/object/${bucket}/${path}`, {
    method: "POST", headers: { ...storageHeaders, "content-type": type, "x-upsert": "true" }, body: bytes,
  });
  if (!r.ok) throw new Error(`photo upload ${r.status}: ${(await r.text()).slice(0, 200)}`);
}
async function removePhotos(paths: string[], bucket = BUCKET) {
  if (!paths.length) return;
  await fetch(`${SUPABASE_URL}/storage/v1/object/${bucket}`, {
    method: "DELETE", headers: { ...storageHeaders, "content-type": "application/json" },
    body: JSON.stringify({ prefixes: paths }),
  }).catch(() => {});
}
async function signPhotos(paths: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  if (!paths.length) return out;
  const r = await fetch(`${SUPABASE_URL}/storage/v1/object/sign/${BUCKET}`, {
    method: "POST", headers: { ...storageHeaders, "content-type": "application/json" },
    body: JSON.stringify({ expiresIn: 6 * 3600, paths }),
  });
  if (!r.ok) return out;
  for (const item of await r.json()) {
    if (item?.signedURL && item?.path) out[item.path] = `${SUPABASE_URL}/storage/v1${item.signedURL}`;
  }
  return out;
}

function parsePhoto(dataUrl: unknown): { bytes: Uint8Array; type: string; ext: string } {
  const m = typeof dataUrl === "string" ? dataUrl.match(/^data:(image\/(jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/) : null;
  if (!m) throw bad("One of the photos could not be read. Take it again.");
  const bytes = unb64(m[3]);
  if (bytes.length > 2_500_000) throw bad("One of the photos is too large. Take it again.");
  return { bytes, type: m[1], ext: m[2] === "jpeg" ? "jpg" : m[2] };
}

function parsePdf(dataUrl: unknown): Uint8Array {
  const head = "data:application/pdf;base64,";
  if (typeof dataUrl !== "string" || !dataUrl.startsWith(head)) throw bad("That file could not be read. Upload a PDF or photos of the pages.");
  if (dataUrl.length > 11_500_000) throw bad("That PDF is too large. Keep it under 8 MB, or upload photos of the pages instead.");
  let bytes: Uint8Array;
  try { bytes = unb64(dataUrl.slice(head.length)); } catch { throw bad("That file could not be read. Try again."); }
  if (String.fromCharCode(...bytes.slice(0, 4)) !== "%PDF") throw bad("That file is not a PDF.");
  return bytes;
}

// ---------- shaping rows for the app ----------

function customerOut(c: Record<string, any>) {
  return {
    id: c.id, name: c.name, company: c.company ?? "", phone: c.phone, email: c.email ?? "", plate: c.plate ?? "",
    status: c.status, banReason: c.ban_reason ?? "", billing: c.billing, accountRequested: c.account_requested,
    createdAt: c.created_at, notes: c.notes ?? "",
    termsVersion: c.agreed_terms_version ?? "", termsAgreedAt: c.agreed_terms_at,
  };
}

async function dropsOut(rows: Record<string, any>[], forAdmin: boolean) {
  const ids = rows.map((r) => r.id);
  const photos = ids.length
    ? await sql`select drop_id, path from dropyard.drop_photos where drop_id in ${sql(ids)} order by created_at, path`
    : [];
  const signed = await signPhotos(photos.map((p) => p.path));
  return rows.map((r) => ({
    id: r.id, ticket: r.ticket_no, createdAt: r.created_at, loadType: r.load_type, loadName: r.load_name,
    priceCents: r.price_cents, materials: r.materials, plate: r.plate ?? "", note: r.note ?? "",
    payMethod: r.pay_method, status: r.status, paidAt: r.paid_at, paidVia: r.paid_via ?? "", afterHours: r.after_hours,
    photos: photos.filter((p) => p.drop_id === r.id).map((p) => signed[p.path]).filter(Boolean),
    ...(forAdmin
      ? {
        flagged: r.flagged, flagReason: r.flag_reason ?? "", adminNote: r.admin_note ?? "", seen: r.seen,
        customer: { id: r.customer_id, name: r.c_name, company: r.c_company ?? "", phone: r.c_phone, billing: r.c_billing, status: r.c_status },
      }
      : {}),
  }));
}

async function balanceOf(customerId: string): Promise<number> {
  const [{ cents }] = await sql`select coalesce(sum(price_cents), 0)::int as cents from dropyard.drops
                                where customer_id = ${customerId} and status = 'unpaid'`;
  return cents;
}

// ---------- customer actions ----------

const actions: Record<string, (req: Request, b: Record<string, any>) => Promise<unknown>> = {
  async config() {
    const { s, adminHash } = await loadSettings();
    return { config: publicConfig(s), ownerSet: !!adminHash };
  },

  async register(_req, b) {
    const name = str(b.name, 80), phone = phoneDigits(b.phone);
    if (name.length < 2) throw bad("Enter your name.");
    if (phone.length !== 10) throw bad("Enter a 10-digit phone number.");
    if (!validPin(b.pin)) throw bad("Pick a PIN of 4 to 8 numbers.");
    const { s } = await loadSettings();
    if (b.agree !== true) throw bad(s.terms ? "You need to agree to the terms to register." : "You need to agree to the yard rules to register.");
    await throttle(`reg:${phone}`);
    const [taken] = await sql`select 1 from dropyard.customers where phone = ${phone}`;
    if (taken) {
      await missed(`reg:${phone}`);
      throw new Fail(409, "exists", "That phone number is already registered. Sign in instead.");
    }
    const [c] = await sql`
      insert into dropyard.customers (name, company, phone, email, plate, pin_hash, account_requested, agreed_rules_at,
                                      agreed_terms_version, agreed_terms_at)
      values (${name}, ${str(b.company, 80) || null}, ${phone}, ${str(b.email, 120) || null},
              ${str(b.plate, 16).toUpperCase() || null}, ${await hashSecret(b.pin)}, ${b.wantsAccount === true}, now(),
              ${s.terms?.version ?? null}, ${s.terms ? sql`now()` : null})
      returning *`;
    return { token: await startSession("customer", c.id), customer: customerOut(c) };
  },

  async login(_req, b) {
    const phone = phoneDigits(b.phone);
    if (phone.length !== 10 || !validPin(b.pin)) throw bad("Enter your phone number and PIN.");
    await throttle(`pin:${phone}`);
    const [c] = await sql`select * from dropyard.customers where phone = ${phone}`;
    if (!c || !(await checkSecret(b.pin, c.pin_hash))) {
      await missed(`pin:${phone}`);
      throw new Fail(401, "wrong", "That phone number and PIN do not match.");
    }
    await cleared(`pin:${phone}`);
    return { token: await startSession("customer", c.id), customer: customerOut(c) };
  },

  async logout(req) {
    const token = req.headers.get("x-dy-token") ?? "";
    if (token) await sql`delete from dropyard.sessions where token_hash = ${await sha256hex(token)}`;
    return { ok: true };
  },

  async me(req) {
    const c = await needCustomer(req);
    const { s } = await loadSettings();
    const rows = await sql`select * from dropyard.drops where customer_id = ${c.id} order by created_at desc limit 60`;
    return {
      customer: customerOut(c), balanceCents: await balanceOf(c.id),
      drops: await dropsOut(rows, false), config: publicConfig(s), needsTerms: needsTerms(c, s),
    };
  },

  async agreeTerms(req, b) {
    const c = await needCustomer(req);
    const { s } = await loadSettings();
    if (!s.terms) return { ok: true };
    if (b.agree !== true) throw bad("Tick the box to agree to the terms.");
    if (str(b.version, 40) !== s.terms.version) throw new Fail(409, "stale", "The terms were just updated. Read the new ones and agree again.");
    await sql`update dropyard.customers set agreed_terms_version = ${s.terms.version}, agreed_terms_at = now() where id = ${c.id}`;
    return { ok: true };
  },

  async profile(req, b) {
    const c = await needCustomer(req);
    const name = str(b.name, 80);
    if (name.length < 2) throw bad("Enter your name.");
    const wants = c.billing === "account" ? false : b.wantsAccount === true;
    const [u] = await sql`
      update dropyard.customers set name = ${name}, company = ${str(b.company, 80) || null},
        email = ${str(b.email, 120) || null}, plate = ${str(b.plate, 16).toUpperCase() || null},
        account_requested = ${wants}
      where id = ${c.id} returning *`;
    return { customer: customerOut(u) };
  },

  async changePin(req, b) {
    const c = await needCustomer(req);
    if (!validPin(b.newPin)) throw bad("Pick a PIN of 4 to 8 numbers.");
    await throttle(`pin:${c.phone}`);
    if (!(await checkSecret(String(b.oldPin ?? ""), c.pin_hash))) {
      await missed(`pin:${c.phone}`);
      throw new Fail(401, "wrong", "Your current PIN is not right.");
    }
    await sql`update dropyard.customers set pin_hash = ${await hashSecret(b.newPin)} where id = ${c.id}`;
    return { ok: true };
  },

  async drop(req, b) {
    const c = await needCustomer(req);
    if (c.status === "banned") {
      throw new Fail(403, "banned", "This account is not allowed to drop at this yard. Call the office.");
    }
    const { s } = await loadSettings();
    const st = yardStatus(s);
    if (s.closed) throw new Fail(403, "closed", s.closedNote || "The yard is closed right now.");
    const afterHours = !st.open;
    const onAccount = c.billing === "account";
    if (s.enforceHours && afterHours && !(s.accountAfterHours && onAccount)) {
      throw new Fail(403, "closed", s.accountAfterHours
        ? "The yard is closed right now. Only customers with an account can drop after hours."
        : "The yard is closed right now. Check-in opens during yard hours.");
    }
    if (needsTerms(c, s)) throw new Fail(403, "terms", "Read and agree to the yard's terms before you check in.");

    const load = s.loadTypes.find((l) => l.id === b.loadType);
    if (!load) throw bad("Pick your load size.");
    const materials = Array.isArray(b.materials) ? b.materials.filter((m: unknown) => s.materials.includes(m as string)) : [];
    if (!materials.length) throw bad("Pick what is in the load.");
    if (b.clean !== true) throw bad("Confirm that the load has nothing the yard refuses.");
    const shots = Array.isArray(b.photos) ? b.photos : [];
    if (shots.length < s.minPhotos) throw bad(s.minPhotos === 1 ? "Add a photo of the load." : `Add at least ${s.minPhotos} photos of the load.`);
    if (shots.length > s.maxPhotos) throw bad(`No more than ${s.maxPhotos} photos.`);
    const parsed = shots.map(parsePhoto);

    let payMethod = str(b.payMethod, 20);
    if (payMethod === "account" && c.billing !== "account") payMethod = "office";
    if (payMethod === "online" && !s.paymentLink) payMethod = "office";
    if (!["account", "office", "online"].includes(payMethod)) payMethod = onAccount ? "account" : "office";
    // Nobody is at the office after hours, so an account customer's load goes on the account.
    if (afterHours && onAccount && payMethod === "office") payMethod = "account";

    const plate = str(b.plate, 16).toUpperCase() || c.plate || null;
    const [d] = await sql`
      insert into dropyard.drops (customer_id, load_type, load_name, price_cents, materials, plate, note, pay_method, after_hours)
      values (${c.id}, ${load.id}, ${load.name}, ${load.priceCents}, ${sql.array(materials)}, ${plate},
              ${str(b.note, 500) || null}, ${payMethod}, ${afterHours})
      returning *`;
    const paths: string[] = [];
    try {
      for (let i = 0; i < parsed.length; i++) {
        const path = `${d.id}/${i + 1}.${parsed[i].ext}`;
        await uploadPhoto(path, parsed[i].bytes, parsed[i].type);
        paths.push(path);
      }
      await sql`insert into dropyard.drop_photos ${sql(paths.map((path) => ({ drop_id: d.id, path })))}`;
    } catch (e) {
      // A drop with no photos is worth nothing to the yard: undo it and let the driver try again.
      await removePhotos(paths);
      await sql`delete from dropyard.drops where id = ${d.id}`;
      console.error("drop photos failed", e);
      throw new Fail(502, "photos", "The photos did not upload. Check your signal and try again.");
    }
    if (plate && plate !== c.plate) await sql`update dropyard.customers set plate = ${plate} where id = ${c.id}`;
    return { drop: (await dropsOut([d], false))[0], balanceCents: await balanceOf(c.id) };
  },

  // ---------- owner actions ----------

  async "admin/claim"(_req, b) {
    const pass = String(b.passcode ?? "");
    if (pass.length < 8) throw bad("Use a passcode of at least 8 characters.");
    const hash = await hashSecret(pass);
    const done = await sql`update dropyard.settings set admin_hash = ${hash} where id = 1 and admin_hash is null returning id`;
    if (!done.length) throw new Fail(409, "claimed", "This yard already has an owner passcode. Sign in with it.");
    return { token: await startSession("admin", null) };
  },

  async "admin/login"(_req, b) {
    await throttle("admin");
    const { adminHash } = await loadSettings();
    if (!(await checkSecret(String(b.passcode ?? ""), adminHash))) {
      await missed("admin");
      throw new Fail(401, "wrong", "That passcode is not right.");
    }
    await cleared("admin");
    return { token: await startSession("admin", null) };
  },

  async "admin/passcode"(req, b) {
    await needAdmin(req);
    const { adminHash } = await loadSettings();
    if (!(await checkSecret(String(b.current ?? ""), adminHash))) throw new Fail(401, "wrong", "Your current passcode is not right.");
    const next = String(b.next ?? "");
    if (next.length < 8) throw bad("Use a passcode of at least 8 characters.");
    await sql`update dropyard.settings set admin_hash = ${await hashSecret(next)} where id = 1`;
    // Sign out every other owner session.
    const keep = await sha256hex(req.headers.get("x-dy-token") ?? "");
    await sql`delete from dropyard.sessions where kind = 'admin' and token_hash <> ${keep}`;
    return { ok: true };
  },

  async "admin/overview"(req) {
    await needAdmin(req);
    const { s } = await loadSettings();
    const tz = s.timezone;
    const [t] = await sql`
      with d as (
        select price_cents, status, flagged, seen, (created_at at time zone ${tz})::date as day
        from dropyard.drops where status <> 'void'
      ), today as (select (now() at time zone ${tz})::date as day)
      select
        (select day from today) as today,
        count(*) filter (where d.day = (select day from today))::int as today_n,
        coalesce(sum(price_cents) filter (where d.day = (select day from today)), 0)::int as today_cents,
        count(*) filter (where d.day > (select day from today) - 7)::int as week_n,
        coalesce(sum(price_cents) filter (where d.day > (select day from today) - 7), 0)::int as week_cents,
        count(*) filter (where date_trunc('month', d.day) = date_trunc('month', (select day from today)))::int as month_n,
        coalesce(sum(price_cents) filter (where date_trunc('month', d.day) = date_trunc('month', (select day from today))), 0)::int as month_cents,
        count(*) filter (where status = 'unpaid')::int as unpaid_n,
        coalesce(sum(price_cents) filter (where status = 'unpaid'), 0)::int as unpaid_cents,
        count(*) filter (where flagged)::int as flagged_n,
        count(*) filter (where not seen)::int as unseen_n
      from d`;
    const series = await sql`
      select to_char(g.day, 'YYYY-MM-DD') as day, count(x.id)::int as n, coalesce(sum(x.price_cents), 0)::int as cents
      from generate_series((now() at time zone ${tz})::date - 13, (now() at time zone ${tz})::date, interval '1 day') as g(day)
      left join dropyard.drops x on (x.created_at at time zone ${tz})::date = g.day::date and x.status <> 'void'
      group by g.day order by g.day`;
    const [cust] = await sql`select count(*)::int as n, count(*) filter (where account_requested and billing <> 'account')::int as requests
                             from dropyard.customers`;
    const requests = await sql`select * from dropyard.customers where account_requested and billing <> 'account' order by created_at desc limit 20`;
    const recent = await sql`
      select x.*, c.name as c_name, c.company as c_company, c.phone as c_phone, c.billing as c_billing, c.status as c_status
      from dropyard.drops x join dropyard.customers c on c.id = x.customer_id
      where (x.created_at at time zone ${tz})::date = (now() at time zone ${tz})::date or not x.seen or (x.flagged and x.status <> 'void')
      order by x.created_at desc limit 60`;
    return {
      totals: t, series, customers: cust.n, requests: requests.map(customerOut),
      drops: await dropsOut(recent, true), config: publicConfig(s),
    };
  },

  async "admin/drops"(req, b) {
    await needAdmin(req);
    const { s } = await loadSettings();
    const tz = s.timezone;
    const days = Number(b.days) || 0;
    const status = ["unpaid", "paid", "void"].includes(b.status) ? b.status : "";
    const q = str(b.q, 60).toLowerCase();
    const qDigits = q.replace(/\D/g, "");
    const rows = await sql`
      select x.*, c.name as c_name, c.company as c_company, c.phone as c_phone, c.billing as c_billing, c.status as c_status
      from dropyard.drops x join dropyard.customers c on c.id = x.customer_id
      where true
        ${days ? sql`and (x.created_at at time zone ${tz})::date > (now() at time zone ${tz})::date - ${days}::int` : sql``}
        ${status ? sql`and x.status = ${status}` : sql``}
        ${b.flagged === true ? sql`and x.flagged` : sql``}
        ${b.customerId ? sql`and x.customer_id = ${str(b.customerId, 40)}` : sql``}
        ${q ? sql`and (lower(c.name) like ${"%" + q + "%"} or lower(coalesce(c.company, '')) like ${"%" + q + "%"}
                   or lower(coalesce(x.plate, '')) like ${"%" + q + "%"}
                   ${qDigits ? sql`or c.phone like ${"%" + qDigits + "%"} or x.ticket_no::text = ${qDigits}` : sql``})` : sql``}
      order by x.created_at desc limit 300`;
    return { drops: await dropsOut(rows, true) };
  },

  async "admin/drop"(req, b) {
    await needAdmin(req);
    const id = str(b.id, 40);
    const [d] = await sql`select * from dropyard.drops where id = ${id}`;
    if (!d) throw new Fail(404, "missing", "That drop was not found.");
    switch (b.do) {
      case "paid": {
        if (d.status !== "unpaid") break;
        const method = str(b.method, 30) || "cash";
        await sql`update dropyard.drops set status = 'paid', paid_at = now(), paid_via = ${method}, seen = true where id = ${id}`;
        await sql`insert into dropyard.payments (customer_id, amount_cents, method, note, drop_ids)
                  values (${d.customer_id}, ${d.price_cents}, ${method}, ${str(b.note, 200) || null}, ${sql.array([id])}::uuid[])`;
        break;
      }
      case "unpaid":
        await sql`update dropyard.drops set status = 'unpaid', paid_at = null, paid_via = null where id = ${id}`;
        break;
      case "void":
        await sql`update dropyard.drops set status = 'void', paid_at = null, paid_via = null, seen = true where id = ${id}`;
        break;
      case "flag":
        await sql`update dropyard.drops set flagged = true, flag_reason = ${str(b.reason, 300) || null}, seen = true where id = ${id}`;
        break;
      case "unflag":
        await sql`update dropyard.drops set flagged = false, flag_reason = null where id = ${id}`;
        break;
      case "note":
        await sql`update dropyard.drops set admin_note = ${str(b.note, 500) || null} where id = ${id}`;
        break;
      case "seen":
        await sql`update dropyard.drops set seen = true where id = ${id}`;
        break;
      default:
        throw bad("Unknown action.");
    }
    const [row] = await sql`
      select x.*, c.name as c_name, c.company as c_company, c.phone as c_phone, c.billing as c_billing, c.status as c_status
      from dropyard.drops x join dropyard.customers c on c.id = x.customer_id where x.id = ${id}`;
    return { drop: (await dropsOut([row], true))[0] };
  },

  async "admin/seenAll"(req) {
    await needAdmin(req);
    await sql`update dropyard.drops set seen = true where not seen`;
    return { ok: true };
  },

  async "admin/customers"(req) {
    await needAdmin(req);
    const rows = await sql`
      select c.*, coalesce(x.unpaid_cents, 0)::int as unpaid_cents, coalesce(x.unpaid_n, 0)::int as unpaid_n,
             coalesce(x.n, 0)::int as drops_n, x.last_at
      from dropyard.customers c
      left join (
        select customer_id, count(*) filter (where status <> 'void') as n, max(created_at) as last_at,
               sum(price_cents) filter (where status = 'unpaid') as unpaid_cents,
               count(*) filter (where status = 'unpaid') as unpaid_n
        from dropyard.drops group by customer_id
      ) x on x.customer_id = c.id
      order by coalesce(x.last_at, c.created_at) desc limit 1000`;
    return {
      customers: rows.map((r) => ({
        ...customerOut(r), unpaidCents: r.unpaid_cents, unpaidCount: r.unpaid_n, dropCount: r.drops_n, lastDropAt: r.last_at,
      })),
    };
  },

  async "admin/customer"(req, b) {
    await needAdmin(req);
    const id = str(b.id, 40);
    const [c] = await sql`select * from dropyard.customers where id = ${id}`;
    if (!c) throw new Fail(404, "missing", "That customer was not found.");

    if (b.do === "billing") {
      const billing = b.billing === "account" ? "account" : "pay_per_load";
      await sql`update dropyard.customers set billing = ${billing}, account_requested = false where id = ${id}`;
    } else if (b.do === "declineAccount") {
      await sql`update dropyard.customers set account_requested = false where id = ${id}`;
    } else if (b.do === "ban") {
      await sql`update dropyard.customers set status = 'banned', ban_reason = ${str(b.reason, 300) || null} where id = ${id}`;
      await sql`delete from dropyard.sessions where customer_id = ${id}`;
    } else if (b.do === "unban") {
      await sql`update dropyard.customers set status = 'active', ban_reason = null where id = ${id}`;
    } else if (b.do === "notes") {
      await sql`update dropyard.customers set notes = ${str(b.notes, 1000) || null} where id = ${id}`;
    } else if (b.do === "resetPin") {
      if (!validPin(b.pin)) throw bad("Pick a PIN of 4 to 8 numbers.");
      await sql`update dropyard.customers set pin_hash = ${await hashSecret(b.pin)} where id = ${id}`;
      await sql`delete from dropyard.sessions where customer_id = ${id}`;
      await cleared(`pin:${c.phone}`);
    } else if (b.do === "payAll") {
      const method = str(b.method, 30) || "check";
      const paid = await sql`update dropyard.drops set status = 'paid', paid_at = now(), paid_via = ${method}, seen = true
                             where customer_id = ${id} and status = 'unpaid' returning id, price_cents`;
      if (paid.length) {
        await sql`insert into dropyard.payments (customer_id, amount_cents, method, note, drop_ids)
                  values (${id}, ${paid.reduce((n, p) => n + p.price_cents, 0)}, ${method}, ${str(b.note, 200) || null},
                          ${sql.array(paid.map((p) => p.id))}::uuid[])`;
      }
    } else if (b.do) {
      throw bad("Unknown action.");
    }

    const [fresh] = await sql`select * from dropyard.customers where id = ${id}`;
    const rows = await sql`
      select x.*, c.name as c_name, c.company as c_company, c.phone as c_phone, c.billing as c_billing, c.status as c_status
      from dropyard.drops x join dropyard.customers c on c.id = x.customer_id
      where x.customer_id = ${id} order by x.created_at desc limit 200`;
    const payments = await sql`select id, created_at, amount_cents, method, note, cardinality(drop_ids) as loads
                               from dropyard.payments where customer_id = ${id} order by created_at desc limit 100`;
    return {
      customer: customerOut(fresh), balanceCents: await balanceOf(id), drops: await dropsOut(rows, true),
      payments: payments.map((p) => ({ id: p.id, createdAt: p.created_at, amountCents: p.amount_cents, method: p.method, note: p.note ?? "", loads: p.loads })),
    };
  },

  async "admin/settings"(req, b) {
    await needAdmin(req);
    if (b.save && typeof b.save === "object") {
      const v = b.save, next: Record<string, unknown> = {};
      next.yardName = str(v.yardName, 80) || DEFAULTS.yardName;
      next.address = str(v.address, 200);
      next.phone = str(v.phone, 30);
      next.timezone = str(v.timezone, 60) || DEFAULTS.timezone;
      try { new Intl.DateTimeFormat("en-US", { timeZone: next.timezone as string }); } catch { throw bad("That time zone is not one this app knows."); }
      const hours: Record<string, [string, string] | null> = {};
      for (const day of DAYS) {
        const h = v.hours?.[day];
        const ok = Array.isArray(h) && /^\d\d:\d\d$/.test(h[0]) && /^\d\d:\d\d$/.test(h[1]) && h[0] < h[1];
        hours[day] = ok ? [h[0], h[1]] : null;
      }
      next.hours = hours;
      next.enforceHours = v.enforceHours !== false;
      next.accountAfterHours = v.accountAfterHours !== false;
      next.closed = v.closed === true;
      next.closedNote = str(v.closedNote, 200);
      const loads = (Array.isArray(v.loadTypes) ? v.loadTypes : [])
        .map((l: any, i: number) => ({
          id: str(l.id, 40) || `load_${Date.now().toString(36)}_${i}`,
          name: str(l.name, 40),
          priceCents: Math.max(0, Math.round(Number(l.priceCents) || 0)),
        }))
        .filter((l: any) => l.name);
      if (!loads.length) throw bad("Keep at least one load size.");
      next.loadTypes = loads;
      const list = (x: unknown, max: number) => (Array.isArray(x) ? x.map((m) => str(m, max)).filter(Boolean).slice(0, 30) : []);
      next.materials = list(v.materials, 40);
      if (!(next.materials as string[]).length) throw bad("Keep at least one accepted material.");
      next.refused = list(v.refused, 60);
      next.rules = str(v.rules, 2000);
      const link = str(v.paymentLink, 300);
      if (link && !/^https:\/\//i.test(link)) throw bad("The payment link has to start with https://");
      next.paymentLink = link;
      next.minPhotos = Math.min(6, Math.max(1, Math.round(Number(v.minPhotos) || 1)));
      next.maxPhotos = Math.max(next.minPhotos as number, DEFAULTS.maxPhotos);
      // Merge, so the logo and terms (saved by their own actions) stay in place.
      await sql`update dropyard.settings set data = data || ${sql.json(next as any)}, updated_at = now() where id = 1`;
    }
    return settingsOut();
  },

  async "admin/logo"(req, b) {
    await needAdmin(req);
    const { s } = await loadSettings();
    let logo: Settings["logo"] = null;
    if (b.image) {
      let img: ReturnType<typeof parsePhoto>;
      try { img = parsePhoto(b.image); } catch { throw bad("That logo could not be read. Use a PNG or JPG picture."); }
      logo = { path: `logo-${Date.now().toString(36)}.${img.ext}` };
      await uploadPhoto(logo.path, img.bytes, img.type, PUBLIC_BUCKET);
    }
    await sql`update dropyard.settings set data = data || ${sql.json({ logo } as any)}, updated_at = now() where id = 1`;
    if (s.logo) await removePhotos([s.logo.path], PUBLIC_BUCKET);
    return settingsOut();
  },

  // The yard's contract. A new upload is a new version, and every customer is asked to agree again.
  async "admin/terms"(req, b) {
    await needAdmin(req);
    const { s } = await loadSettings();
    let terms: Settings["terms"] = null;
    if (!b.remove) {
      const version = Date.now().toString(36);
      const files: { path: string; type: string; bytes: Uint8Array }[] = [];
      if (b.pdf) {
        files.push({ path: `terms-${version}.pdf`, type: "application/pdf", bytes: parsePdf(b.pdf) });
      } else {
        const pages = Array.isArray(b.images) ? b.images : [];
        if (!pages.length) throw bad("Upload a PDF or photos of the pages.");
        if (pages.length > 12) throw bad("No more than 12 pages. For a longer contract, upload it as a PDF.");
        pages.map(parsePhoto).forEach((p, i) => files.push({ path: `terms-${version}-${i + 1}.${p.ext}`, type: p.type, bytes: p.bytes }));
      }
      for (const f of files) await uploadPhoto(f.path, f.bytes, f.type, PUBLIC_BUCKET);
      terms = { version, at: new Date().toISOString(), files: files.map(({ path, type }) => ({ path, type })) };
    }
    await sql`update dropyard.settings set data = data || ${sql.json({ terms } as any)}, updated_at = now() where id = 1`;
    if (s.terms) await removePhotos(s.terms.files.map((f) => f.path), PUBLIC_BUCKET);
    return settingsOut();
  },
};

async function settingsOut() {
  const { s } = await loadSettings();
  const [n] = await sql`select count(*)::int as total,
                          count(*) filter (where agreed_terms_version = ${s.terms?.version ?? ""})::int as agreed
                        from dropyard.customers`;
  return { settings: s, config: publicConfig(s), customerCount: n.total, termsAgreed: n.agreed };
}

// ---------- entry ----------

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const action = new URL(req.url).pathname.match(/\/api\/(.+?)\/?$/)?.[1] ?? "";
  if (req.method !== "POST" || !actions[action]) return json({ error: "Not found.", code: "missing" }, 404);
  if (Number(req.headers.get("content-length") ?? 0) > 16_000_000) {
    return json({ error: "That upload is too large. Use fewer photos.", code: "large" }, 413);
  }
  try {
    let body: Record<string, any> = {};
    try { body = (await req.json()) ?? {}; } catch { body = {}; }
    return json(await actions[action](req, body));
  } catch (e) {
    if (e instanceof Fail) return json({ error: e.message, code: e.code }, e.status);
    console.error(action, e);
    return json({ error: "Something went wrong on our end. Try again.", code: "server" }, 500);
  }
});
