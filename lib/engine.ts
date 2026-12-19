// Context War decision engine (deterministic, rules-first).
// Pipeline: normalize input -> extract facts per record -> resolve authority
// and supersession -> evaluate criteria -> decide -> pick minimal evidence.
//
// ASSUMPTIONS (the rulebook does not publish these; revisit if scores say so):
//  - ineligible evidence   = the policy record + the disqualifying record
//  - insufficient evidence = the conflicting records, or the policy that needs the missing fact
//  - a draft policy is never binding when a final policy exists
//  - unofficial messages (WhatsApp, rumours, "claims") never count as proof

export type Decision = "eligible" | "ineligible" | "insufficient_info";

export interface InputDoc {
  id: string;
  text: string;
  meta: Record<string, string>;
}
export interface NormalizedInput {
  caseId: string;
  question: string;
  docs: InputDoc[];
}
export interface EngineResult {
  decision: Decision;
  evidence: string[];
  trace: string[];
  needsLlm: boolean;
}

export class InputError extends Error {}

// ---------------------------------------------------------------- input

function pick(o: unknown, keys: string[]): unknown {
  if (!o || typeof o !== "object") return undefined;
  const rec = o as Record<string, unknown>;
  for (const k of keys) {
    if (rec[k] !== undefined && rec[k] !== null) return rec[k];
  }
  return undefined;
}

const ID_KEYS = ["id", "doc_id", "docId", "document_id", "documentId", "name"];
const TEXT_KEYS = ["text", "content", "body", "description", "message", "snippet"];

export function normalizeInput(body: unknown): NormalizedInput {
  if (!body || typeof body !== "object") throw new InputError("Body must be a JSON object");
  const caseId = String(pick(body, ["caseId", "case_id", "caseID", "id"]) ?? "");
  const question = String(pick(body, ["question", "query", "q", "prompt"]) ?? "");
  const rawDocs = pick(body, ["documents", "docs", "records", "packet"]);

  let list: unknown[];
  if (Array.isArray(rawDocs)) {
    list = rawDocs;
  } else if (rawDocs && typeof rawDocs === "object") {
    list = Object.entries(rawDocs as Record<string, unknown>).map(([id, v]) =>
      v && typeof v === "object" ? { id, ...(v as object) } : { id, text: String(v) }
    );
  } else {
    throw new InputError("documents is required");
  }
  if (list.length === 0) throw new InputError("documents is empty");

  const seen = new Set<string>();
  const docs: InputDoc[] = list.map((d) => {
    if (!d || typeof d !== "object") throw new InputError("each document must be an object");
    const id = String(pick(d, ID_KEYS) ?? "").trim();
    if (!id) throw new InputError("document without id");
    if (seen.has(id)) throw new InputError("duplicate document id: " + id);
    seen.add(id);
    const text = String(pick(d, TEXT_KEYS) ?? "");
    const meta: Record<string, string> = {};
    for (const [k, v] of Object.entries(d as Record<string, unknown>)) {
      if (ID_KEYS.includes(k) || TEXT_KEYS.includes(k)) continue;
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") meta[k] = String(v);
      else if (Array.isArray(v)) meta[k] = v.map(String).join(", ");
    }
    return { id, text, meta };
  });
  return { caseId, question, docs };
}

// ---------------------------------------------------------------- extraction

type FactKey = "minCgpa" | "maxBacklogs" | "cgpa" | "backlogs";
type Facts = Partial<Record<FactKey, number>>;

interface Parsed {
  doc: InputDoc;
  facts: Facts;
  official: boolean;
  draft: boolean;
  stale: boolean;
  isCorrection: boolean;
  refs: string[];
  superseded: boolean;
}

const WORDNUM: Record<string, number> = {
  zero: 0, no: 0, nil: 0, none: 0, one: 1, two: 2, three: 3, four: 4, five: 5,
};
function toNum(s: string): number | undefined {
  const t = s.trim().toLowerCase();
  if (/^\d+$/.test(t)) return parseInt(t, 10);
  return WORDNUM[t];
}

const THRESH =
  /\b(requires?|required|requirement|minimum|min|at least|no less than|not less than|not below|must|should have|criteria|cut-?off|threshold|maximum|at most|no more than|not more than|allowed|permitted|only students|candidates with)\b|>=|≥|or above|or higher/i;
const UNOFFICIAL =
  /\b(whatsapp|telegram|sms|group chat|chat|text message|rumou?rs?|unofficial|informal|hearsay|forwarded|heard|unverified|unconfirmed|word of mouth|social media|instagram|friends?|seniors?|claims?|claimed)\b/i;
const STALE = /\b(outdated|obsolete|superseded|withdrawn|rescinded|archived|no longer (valid|applicable|in force))\b/i;
const CORR =
  /\b(correct(ion|ed|s)?|amend(ed|ment|s)?|revis(ed|ion)|supersed(es|ing)|replac(es|ed|ing)|overrid(es|ing)|errata|rectif(y|ied)|voids?|voided)\b/i;
const DRAFTWORD = /\b(draft|proposed|tentative|under review|pending approval)\b/i;
const FINALWORD = /\b(final|ratified)\b/i;

function cgpaIn(clause: string): number | undefined {
  if (!/c\.?g\.?p\.?a|gpa/i.test(clause)) return undefined;
  const a = /(?:c\.?g\.?p\.?a|gpa)\D{0,25}?(\d{1,2}(?:\.\d+)?)(?!\d)/i.exec(clause);
  const b = /(\d{1,2}(?:\.\d+)?)(?!\d)\s*(?:\/\s*10\s*)?(?:(?:or|and)\s+(?:above|higher|more)\s*)?(?:c\.?g\.?p\.?a|gpa)/i.exec(clause);
  const m = a ?? b;
  if (!m) return undefined;
  const v = parseFloat(m[1]);
  return v >= 0 && v <= 10 ? v : undefined;
}

const NUMW = "(\\d+|zero|one|two|three|four|five)";
const BL = "(?:active\\s+|current\\s+|pending\\s+)?(?:backlogs?|arrears?)";
const B0 = new RegExp("(?:no more than|at most|not more than|maximum(?: of)?|up to|max\\.?)\\s*" + NUMW + "\\s*" + BL, "i");
const B3 = new RegExp("\\b(no|zero|nil|without any|not have any|does not have any)\\b[^.,;]{0,25}" + BL, "i");
const B1 = new RegExp("(?:backlogs?|arrears?)(?:\\s+count)?\\s*(?:[:=]|is|are|was|of|stands at)\\s*" + NUMW + "|(?:backlogs?|arrears?)(?:\\s+count)?\\s*(?:[:=]|is|are|was|of)\\s*(no|nil|none)", "i");
const B2 = new RegExp(NUMW + "\\s+" + BL, "i");
const B4 = /(?:backlogs?|arrears?)[^.,;]{0,20}\b(cleared|nil|none)\b|\b(?:cleared|no pending)\s+(?:all\s+)?(?:(?:his|her|the|their)\s+)?(?:backlogs?|arrears?)/i;

function backlogIn(clause: string): number | undefined {
  if (!/backlog|arrear/i.test(clause)) return undefined;
  let m = B0.exec(clause);
  if (m) return toNum(m[1]);
  m = B3.exec(clause);
  if (m) return 0;
  m = B1.exec(clause);
  if (m) return toNum(m[1] ?? m[2]);
  m = B2.exec(clause);
  if (m) return toNum(m[1]);
  m = B4.exec(clause);
  if (m) return 0;
  return undefined;
}

// "CGPA was 6.8 and is now 7.1" -> the NEW value wins.
const NOWV = new RegExp(
  "(?:\\bnow\\b|corrected to|revised to|changed to|updated to|should be|actually|correct value is)\\s*(?:is|be|:)?\\s*(\\d+(?:\\.\\d+)?|zero|no|nil|none|one|two|three|four|five)(?!\\d)",
  "i"
);
function newValueIn(sentence: string): number | undefined {
  const m = NOWV.exec(sentence);
  if (!m) return undefined;
  if (/^\d+(\.\d+)?$/.test(m[1])) return parseFloat(m[1]);
  return toNum(m[1]);
}

function sentencesOf(s: string): string[] {
  return s.split(/[;\n]|(?<!\d)\.(?!\d)|\.\s/).map((x) => x.trim()).filter(Boolean);
}

function esc(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseDoc(doc: InputDoc, idRes: Map<string, RegExp>): Parsed {
  const metaStr = Object.entries(doc.meta).map(([k, v]) => k + ": " + v);
  const full = [...metaStr, doc.text].join(". ");
  const sentences = sentencesOf(full);

  const facts: Facts = {};
  for (const s of sentences) {
    const policyish = THRESH.test(s);
    const nv = newValueIn(s);
    if (nv !== undefined && !policyish) {
      if (/c\.?g\.?p\.?a|gpa/i.test(s) && nv <= 10) { facts.cgpa = nv; continue; }
      if (/backlog|arrear/i.test(s)) { facts.backlogs = nv; continue; }
    }
    for (const c of s.split(/\band\b|,|\bwith\b|\bbut\b|\bwhile\b/i)) {
      const cg = cgpaIn(c);
      if (cg !== undefined) {
        if (policyish) { if (facts.minCgpa === undefined) facts.minCgpa = cg; }
        else if (facts.cgpa === undefined) facts.cgpa = cg;
      }
      const bl = backlogIn(c);
      if (bl !== undefined) {
        if (policyish) { if (facts.maxBacklogs === undefined) facts.maxBacklogs = bl; }
        else if (facts.backlogs === undefined) facts.backlogs = bl;
      }
    }
  }

  const head = metaStr.join(" ") + " " + (doc.text.split(/[.;\n]/)[0] ?? "");
  const isFinal = FINALWORD.test(head);
  const draft = !isFinal && DRAFTWORD.test(head);
  const stale = STALE.test(head);
  const official = !UNOFFICIAL.test(full);

  const corrSentences = sentences.filter((s) => CORR.test(s));
  const isCorrection = corrSentences.length > 0;
  const refs: string[] = [];
  for (const [id, re] of idRes) {
    if (id === doc.id) continue;
    if (corrSentences.some((s) => re.test(s))) refs.push(id);
  }
  return { doc, facts, official, draft, stale, isCorrection, refs, superseded: false };
}

// ---------------------------------------------------------------- resolution

interface Res {
  status: "ok" | "missing" | "conflict";
  docs: Parsed[];
  value?: number;
}

function resolve(docs: Parsed[], key: FactKey): Res {
  const withV = docs.filter((p) => p.facts[key] !== undefined);
  if (withV.length === 0) return { status: "missing", docs: [] };
  const values = Array.from(new Set(withV.map((p) => p.facts[key] as number)));
  if (values.length > 1) {
    const reps = values.map((v) => withV.find((p) => p.facts[key] === v) as Parsed);
    return { status: "conflict", docs: reps };
  }
  return { status: "ok", docs: withV, value: values[0] };
}

function pairs(a: Parsed[], b: Parsed[]): string[][] {
  const out: string[][] = [];
  for (const p of a) {
    for (const s of b) {
      out.push(p === s ? [p.doc.id] : [p.doc.id, s.doc.id]);
    }
  }
  return out;
}

function minUnion(groups: string[][][]): string[] {
  let best: string[] = [];
  let found = false;
  const rec = (i: number, cur: string[]): void => {
    if (i === groups.length) {
      if (!found || cur.length < best.length) { best = cur.slice(); found = true; }
      return;
    }
    if (found && cur.length >= best.length) return;
    for (const alt of groups[i]) {
      rec(i + 1, Array.from(new Set([...cur, ...alt])));
    }
  };
  rec(0, []);
  return best;
}

const STOP = new Set([
  "Is", "Does", "Do", "Can", "Will", "Would", "Should", "Could", "Which", "What", "Who", "Whether",
  "Are", "Student", "Students", "Placement", "Drive", "Campus", "Qualify", "Qualifies", "Eligible",
  "Eligibility", "Based", "Please", "The", "For", "Given", "Did", "Has", "Have", "Why", "Policy",
  "Per", "Using", "According", "Determine", "Decide", "Check", "Answer", "Office", "Record", "Records",
]);

const hasStudent = (p: Parsed) => p.facts.cgpa !== undefined || p.facts.backlogs !== undefined;
const hasPolicy = (p: Parsed) => p.facts.minCgpa !== undefined || p.facts.maxBacklogs !== undefined;

export function decide(input: NormalizedInput): EngineResult {
  const trace: string[] = [];
  const docs = [...input.docs].sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
  const known = new Set(docs.map((d) => d.id));

  const idRes = new Map<string, RegExp>();
  for (const d of docs) idRes.set(d.id, new RegExp("(?<![A-Za-z0-9])" + esc(d.id) + "(?![A-Za-z0-9])", "i"));
  const parsed = docs.map((d) => parseDoc(d, idRes));

  const mentions = (p: Parsed, tok: string) =>
    new RegExp("\\b" + tok + "\\b", "i").test(p.doc.text + " " + Object.values(p.doc.meta).join(" "));

  // who is the question about?
  const tokens = Array.from(new Set(input.question.match(/\b[A-Z][a-z]{2,}\b/g) ?? [])).filter((t) => !STOP.has(t));
  let studentTok = "";
  let companyTok = "";
  let bestS = 0;
  let bestC = 0;
  for (const t of tokens) {
    const sm = parsed.filter((p) => hasStudent(p) && !hasPolicy(p) && mentions(p, t)).length;
    const pm = parsed.filter((p) => hasPolicy(p) && mentions(p, t)).length;
    if (sm - pm > bestS) { bestS = sm - pm; studentTok = t; }
    if (pm - sm > bestC) { bestC = pm - sm; companyTok = t; }
  }
  trace.push("student=" + (studentTok || "?") + " company=" + (companyTok || "?"));

  let policySet = parsed.filter(hasPolicy);
  if (companyTok && policySet.some((p) => mentions(p, companyTok))) {
    policySet = policySet.filter((p) => mentions(p, companyTok));
  }
  let studentSet = parsed.filter(hasStudent);
  if (studentTok && studentSet.some((p) => mentions(p, studentTok))) {
    const named = new Set(studentSet.filter((p) => mentions(p, studentTok)).map((p) => p.doc.id));
    studentSet = studentSet.filter((p) => named.has(p.doc.id) || (p.isCorrection && p.refs.some((r) => named.has(r))));
  }

  // supersession by official corrections
  const byId = new Map(parsed.map((p) => [p.doc.id, p]));
  const keysOf = (p: Parsed) => Object.keys(p.facts) as FactKey[];
  for (const c of parsed) {
    if (!c.isCorrection || !c.official || c.stale) continue;
    const cKeys = keysOf(c);
    if (c.refs.length > 0) {
      for (const r of c.refs) {
        const t = byId.get(r);
        if (!t || t === c) continue;
        if (cKeys.length > 0 && !cKeys.some((k) => t.facts[k] !== undefined)) continue;
        t.superseded = true;
        trace.push(c.doc.id + " supersedes " + t.doc.id);
      }
    } else {
      for (const set of [studentSet, policySet]) {
        if (!set.includes(c)) continue;
        for (const t of set) {
          if (t === c || t.isCorrection) continue;
          if (cKeys.some((k) => t.facts[k] !== undefined)) {
            t.superseded = true;
            trace.push(c.doc.id + " supersedes " + t.doc.id + " (no explicit ref)");
          }
        }
      }
    }
  }

  const usable = (p: Parsed) => p.official && !p.stale && !p.superseded;
  const polAll = policySet.filter(usable);
  const finals = polAll.filter((p) => !p.draft);
  const stuDocs = studentSet.filter(usable);

  const criteria: { name: string; pol: FactKey; stu: FactKey }[] = [
    { name: "cgpa", pol: "minCgpa", stu: "cgpa" },
    { name: "backlogs", pol: "maxBacklogs", stu: "backlogs" },
  ];

  // a record talks about CGPA/backlogs but we extracted nothing for that topic -> low confidence
  const unparsed = parsed.filter(
    (p) =>
      (/cgpa|gpa/i.test(p.doc.text) && p.facts.cgpa === undefined && p.facts.minCgpa === undefined) ||
      (/backlog|arrear/i.test(p.doc.text) && p.facts.backlogs === undefined && p.facts.maxBacklogs === undefined)
  );
  let needsLlm = unparsed.length > 0;

  const safe = (ids: string[], why: string): string[] => {
    const uniq = Array.from(new Set(ids)).filter((i) => known.has(i));
    if (uniq.length >= 1 && uniq.length <= 5) return uniq;
    trace.push("evidence invalid (" + why + "), using first valid id");
    return uniq.length > 5 ? uniq.slice(0, 5) : [docs[0].id];
  };

  const required = criteria.filter((c) => finals.some((p) => p.facts[c.pol] !== undefined));
  if (required.length === 0) {
    needsLlm = true;
    const drafts = polAll.filter((p) => p.draft).map((p) => p.doc.id);
    trace.push("no final policy found");
    return { decision: "insufficient_info", evidence: safe(drafts, "no policy"), trace, needsLlm };
  }

  type Eval = { name: string; state: "pass" | "fail" | "indeterminate"; alts: string[][]; why: string };
  const evals: Eval[] = required.map((c) => {
    const pol = resolve(finals, c.pol);
    const stu = resolve(stuDocs, c.stu);
    if (pol.status === "conflict") {
      return { name: c.name, state: "indeterminate" as const, alts: [pol.docs.map((p) => p.doc.id)], why: "conflicting final policies" };
    }
    if (stu.status === "conflict") {
      return { name: c.name, state: "indeterminate" as const, alts: [stu.docs.map((p) => p.doc.id)], why: "conflicting records" };
    }
    if (stu.status === "missing") {
      return { name: c.name, state: "indeterminate" as const, alts: [[pol.docs[0].doc.id]], why: "no record for " + c.name };
    }
    const need = pol.value as number;
    const have = stu.value as number;
    const pass = c.name === "cgpa" ? have >= need : have <= need;
    return { name: c.name, state: pass ? ("pass" as const) : ("fail" as const), alts: pairs(pol.docs, stu.docs), why: c.name + " " + have + " vs " + need };
  });
  for (const e of evals) trace.push(e.name + ": " + e.state + " (" + e.why + ")");

  const fails = evals.filter((e) => e.state === "fail");
  if (fails.length > 0) {
    const cands = fails.map((e) => minUnion([e.alts]));
    let bi = 0;
    for (let i = 1; i < cands.length; i++) if (cands[i].length < cands[bi].length) bi = i;
    return { decision: "ineligible", evidence: safe(cands[bi], "ineligible"), trace, needsLlm };
  }
  const open = evals.filter((e) => e.state === "indeterminate");
  if (open.length > 0) {
    const cands = open.map((e) => e.alts[0]);
    let bi = 0;
    for (let i = 1; i < cands.length; i++) if (cands[i].length < cands[bi].length) bi = i;
    return { decision: "insufficient_info", evidence: safe(cands[bi], "insufficient"), trace, needsLlm };
  }
  return { decision: "eligible", evidence: safe(minUnion(evals.map((e) => e.alts)), "eligible"), trace, needsLlm };
}