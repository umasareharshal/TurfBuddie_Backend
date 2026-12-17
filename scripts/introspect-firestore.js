/**
 * READ-ONLY Firestore schema introspection.
 *
 * Samples documents from every collection (and their subcollections) and writes a schema report:
 * field paths, types, presence %, string formats, enum candidates and number ranges.
 *
 * Safety:
 *  - Every Firestore write API is disabled before connecting; the script aborts if that fails.
 *  - Use a service account that only has the "Cloud Datastore Viewer" role, so writes are
 *    also rejected by Google.
 *  - No real values are written to the report except enum-like values of non-sensitive fields.
 *    Document IDs are never printed.
 *
 * Usage:
 *   node scripts/introspect-firestore.js --key secrets/firebase-prod-readonly.json
 *   options: --sample 200 (docs per collection)  --sub-sample 20  --sub-parents 10  --out docs
 */
/* eslint-disable no-console */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { cert, initializeApp } from 'firebase-admin/app';
import {
  BulkWriter,
  CollectionReference,
  DocumentReference,
  Firestore,
  GeoPoint,
  getFirestore,
  Timestamp,
  Transaction,
  WriteBatch,
} from 'firebase-admin/firestore';

// ---------------------------------------------------------------------------------------------
// 1. Block every write API
// ---------------------------------------------------------------------------------------------
const BLOCKED = Symbol('blocked');

function blockWrites() {
  const targets = [
    [DocumentReference.prototype, ['set', 'update', 'delete', 'create']],
    [CollectionReference.prototype, ['add']],
    [WriteBatch.prototype, ['set', 'update', 'delete', 'create', 'commit']],
    [Transaction.prototype, ['set', 'update', 'delete', 'create']],
    [BulkWriter.prototype, ['set', 'update', 'delete', 'create', 'flush', 'close']],
    [Firestore.prototype, ['batch', 'bulkWriter', 'runTransaction', 'recursiveDelete']],
  ];
  for (const [proto, methods] of targets) {
    for (const method of methods) {
      const blocked = () => {
        throw new Error(`READ-ONLY MODE: ${method}() is blocked by introspect-firestore.js`);
      };
      blocked[BLOCKED] = true;
      proto[method] = blocked;
    }
  }
  // Verify without touching the network.
  const ok = targets.every(([proto, methods]) => methods.every((m) => proto[m]?.[BLOCKED]));
  if (!ok) throw new Error('Failed to block Firestore write APIs, aborting.');
}

// ---------------------------------------------------------------------------------------------
// 2. Value classification (no raw values leave this file unless explicitly safe)
// ---------------------------------------------------------------------------------------------
const SENSITIVE_NAME =
  /(name|email|phone|mobile|whatsapp|address|uid|user|owner|referr|referee|token|otp|code|key|secret|password|hash|signature|razorpay|payment|order|transaction|upi|account|ifsc|pan|aadhar|dob|birth|pincode|area|lat|lng|location|coordinates|message|text|body|note|description|image|url|ip|captain|player|organizer|member|reason|trace|contact|comment|remark|feedback)/i;
// IDs: `turfId`, `owner_id`, `id` (case-sensitive so `paid` is not matched).
const ID_NAME = /(_id|[a-z]Id|^id)$/;
const isSensitive = (name) => SENSITIVE_NAME.test(name) || ID_NAME.test(name);

// Enum values are only reported when seen at least this many times; one-off values
// (typically free text containing names) are counted but never printed.
const MIN_ENUM_OCCURRENCES = 2;

function typeOf(value) {
  if (value === null) return 'null';
  if (value instanceof Timestamp) return 'timestamp';
  if (value instanceof GeoPoint) return 'geopoint';
  if (value instanceof DocumentReference) return 'reference';
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return 'bytes';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'object') return 'map';
  return typeof value;
}

const STRING_FORMATS = [
  ['empty', (s) => s.length === 0],
  ['email', (s) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s)],
  ['phone', (s) => /^\+?\d[\d\s-]{8,14}$/.test(s)],
  ['url', (s) => /^https?:\/\//i.test(s)],
  ['iso-datetime', (s) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s)],
  ['date YYYY-MM-DD', (s) => /^\d{4}-\d{2}-\d{2}$/.test(s)],
  ['datetime "YYYY-MM-DD HH:MM:SS"', (s) => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(s)],
  ['date DD/MM/YYYY', (s) => /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(s)],
  ['day-month e.g. "23 May"', (s) => /^\d{1,2} [A-Za-z]{3,9}$/.test(s.trim())],
  ['weekday e.g. "Mon"', (s) => /^(mon|tue|wed|thu|fri|sat|sun)[a-z]*$/i.test(s.trim())],
  [
    'time-range e.g. "9 AM - 10 AM"',
    (s) => /^\d{1,2}(:\d{2})?\s?(AM|PM)?\s?-\s?\d{1,2}(:\d{2})?\s?(AM|PM)?$/i.test(s.trim()),
  ],
  ['time e.g. "09:00"', (s) => /^\d{1,2}(:\d{2})\s?(AM|PM)?$/i.test(s.trim())],
  ['numeric-string', (s) => /^-?\d+(\.\d+)?$/.test(s)],
  ['firebase-id', (s) => /^[A-Za-z0-9]{20,28}$/.test(s)],
  ['json-like', (s) => /^\s*[[{]/.test(s)],
];

const stringFormat = (s) => STRING_FORMATS.find(([, test]) => test(s))?.[0] ?? 'text';

function looksDynamicKeys(keys) {
  if (keys.length > 25) return true;
  return (
    keys.length > 0 &&
    keys.every((k) => /^\d+$/.test(k) || /^[A-Za-z0-9_-]{20,}$/.test(k) || /^\+?\d{10,}$/.test(k))
  );
}

// ---------------------------------------------------------------------------------------------
// 3. Schema accumulator
// ---------------------------------------------------------------------------------------------
const MAX_ARRAY_ITEMS = 500;
const MAX_DISTINCT = 30;

class SchemaStats {
  constructor() {
    this.docs = 0;
    this.fields = new Map();
    this.docIdFormats = new Map();
  }

  field(p) {
    if (!this.fields.has(p)) {
      this.fields.set(p, {
        occ: 0,
        containerOcc: 0,
        types: new Map(),
        formats: new Map(),
        distinct: new Map(), // value -> occurrences
        distinctOverflow: false,
        num: { min: Infinity, max: -Infinity, int: true },
        len: { min: Infinity, max: -Infinity },
        arr: { maxLen: 0, totalLen: 0, count: 0 },
        bool: { true: 0, false: 0 },
        ts: { min: null, max: null },
        dynamicKeys: false,
      });
    }
    return this.fields.get(p);
  }

  addDoc(id, data) {
    this.docs += 1;
    const idFormat = stringFormat(id);
    this.docIdFormats.set(idFormat, (this.docIdFormats.get(idFormat) ?? 0) + 1);
    this.walkMap('', data);
  }

  walkMap(prefix, obj) {
    const keys = Object.keys(obj);
    const dynamic = looksDynamicKeys(keys);
    if (prefix && dynamic) this.field(prefix).dynamicKeys = true;
    for (const key of keys) {
      const segment = dynamic ? '{key}' : key;
      this.walkValue(prefix ? `${prefix}.${segment}` : segment, obj[key], key);
    }
  }

  walkValue(p, value, leafName) {
    const f = this.field(p);
    const type = typeOf(value);
    f.occ += 1;
    f.types.set(type, (f.types.get(type) ?? 0) + 1);
    const sensitive = isSensitive(leafName) || SENSITIVE_NAME.test(p);

    switch (type) {
      case 'string': {
        const fmt = stringFormat(value);
        f.formats.set(fmt, (f.formats.get(fmt) ?? 0) + 1);
        f.len.min = Math.min(f.len.min, value.length);
        f.len.max = Math.max(f.len.max, value.length);
        const safeForEnum =
          !sensitive && value.length <= 40 && ['text', 'weekday e.g. "Mon"'].includes(fmt);
        if (safeForEnum && !f.distinctOverflow) {
          f.distinct.set(value, (f.distinct.get(value) ?? 0) + 1);
          if (f.distinct.size > MAX_DISTINCT) f.distinctOverflow = true;
        } else if (!safeForEnum && fmt !== 'empty') {
          f.distinctOverflow = true;
        }
        break;
      }
      case 'number':
        if (!sensitive) {
          f.num.min = Math.min(f.num.min, value);
          f.num.max = Math.max(f.num.max, value);
        }
        if (!Number.isInteger(value)) f.num.int = false;
        break;
      case 'boolean':
        f.bool[value] += 1;
        break;
      case 'timestamp': {
        const month = value.toDate().toISOString().slice(0, 7);
        if (!f.ts.min || month < f.ts.min) f.ts.min = month;
        if (!f.ts.max || month > f.ts.max) f.ts.max = month;
        break;
      }
      case 'array': {
        f.arr.maxLen = Math.max(f.arr.maxLen, value.length);
        f.arr.totalLen += value.length;
        f.arr.count += 1;
        const itemPath = `${p}[]`;
        for (const item of value.slice(0, MAX_ARRAY_ITEMS))
          this.walkValue(itemPath, item, leafName);
        break;
      }
      case 'map':
        f.containerOcc += 1;
        this.walkMap(p, value);
        break;
      default:
        break;
    }
  }

  /** Presence % relative to how often the parent container existed. */
  presence(p) {
    const f = this.fields.get(p);
    if (p.endsWith('[]')) return 1; // array items: see arrayLength on the parent instead
    const cut = Math.max(p.lastIndexOf('.'), -1);
    if (cut === -1) return f.occ / this.docs;
    const parent = this.fields.get(p.slice(0, cut));
    return parent?.containerOcc ? Math.min(f.occ / parent.containerOcc, 1) : 1;
  }

  enumInfo(f) {
    if (f.distinctOverflow || f.distinct.size === 0 || f.distinct.size > 15) return {};
    const repeated = [...f.distinct].filter(([, n]) => n >= MIN_ENUM_OCCURRENCES).map(([v]) => v);
    const hidden = f.distinct.size - repeated.length;
    return {
      ...(repeated.length && { enumCandidates: repeated.sort() }),
      ...(hidden && { enumHiddenOneOffValues: hidden }),
    };
  }

  toJSON() {
    const fields = [...this.fields.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([p, f]) => ({
        path: p,
        types: Object.fromEntries(f.types),
        presence: Math.round(this.presence(p) * 1000) / 10,
        ...(f.formats.size && { stringFormats: Object.fromEntries(f.formats) }),
        ...(f.len.max >= 0 && { stringLength: [f.len.min, f.len.max] }),
        ...this.enumInfo(f),
        ...(Number.isFinite(f.num.min) && { numberRange: [f.num.min, f.num.max] }),
        ...(f.types.has('number') && { integerOnly: f.num.int }),
        ...(f.arr.count && {
          arrayLength: { max: f.arr.maxLen, avg: Math.round(f.arr.totalLen / f.arr.count) },
        }),
        ...(f.types.has('boolean') && { booleans: f.bool }),
        ...(f.ts.min && { timestampRange: [f.ts.min, f.ts.max] }),
        ...(f.dynamicKeys && { dynamicKeys: true }),
      }));
    return { sampledDocs: this.docs, docIdFormats: Object.fromEntries(this.docIdFormats), fields };
  }
}

// ---------------------------------------------------------------------------------------------
// 4. Crawl
// ---------------------------------------------------------------------------------------------
async function countDocs(ref) {
  try {
    return (await ref.count().get()).data().count;
  } catch {
    return null;
  }
}

const MAX_DEPTH = 2;

/**
 * Samples one level of collections (a top-level collection, or the same-named subcollection
 * under several parents) into a single SchemaStats, then recurses into their subcollections.
 */
async function introspectGroup(name, refs, opts, depth) {
  const stats = new SchemaStats();
  const docs = [];
  const perRefLimit = depth === 0 ? opts.limit : opts.subLimit;

  for (const ref of refs) {
    const snap = await ref.limit(perRefLimit).get();
    snap.docs.forEach((doc) => {
      stats.addDoc(doc.id, doc.data());
      docs.push(doc);
    });
  }
  console.log(
    `${'  '.repeat(depth)}${name}: sampled ${stats.docs} docs from ${refs.length} ref(s)`,
  );

  // Discover subcollections on up to `subParents` sampled docs.
  const parents = docs.slice(0, opts.subParents);
  const subRefs = new Map();
  if (depth < MAX_DEPTH) {
    for (const doc of parents) {
      for (const sub of await doc.ref.listCollections()) {
        if (!subRefs.has(sub.id)) subRefs.set(sub.id, []);
        subRefs.get(sub.id).push(sub);
      }
    }
  }

  const subcollections = [];
  for (const [subName, list] of subRefs) {
    const sub = await introspectGroup(subName, list, opts, depth + 1);
    subcollections.push({ ...sub, parentsChecked: parents.length, parentsWithIt: list.length });
  }

  return { name, schema: stats.toJSON(), subcollections };
}

// ---------------------------------------------------------------------------------------------
// 5. Report
// ---------------------------------------------------------------------------------------------
function fieldNotes(f) {
  const notes = [];
  if (f.enumCandidates) notes.push(`values: ${f.enumCandidates.map((v) => `\`${v}\``).join(', ')}`);
  if (f.enumHiddenOneOffValues) notes.push(`+${f.enumHiddenOneOffValues} one-off value(s) hidden`);
  if (f.stringFormats) {
    const fmts = Object.entries(f.stringFormats)
      .filter(([k]) => k !== 'text' || Object.keys(f.stringFormats).length > 1)
      .map(([k, v]) => `${k} (${v})`);
    if (fmts.length) notes.push(`formats: ${fmts.join(', ')}`);
  }
  if (f.numberRange) notes.push(`range ${f.numberRange[0]}..${f.numberRange[1]}`);
  if (f.integerOnly === false) notes.push('decimals');
  if (f.arrayLength) notes.push(`array len avg ${f.arrayLength.avg}, max ${f.arrayLength.max}`);
  if (f.booleans) notes.push(`true ${f.booleans.true} / false ${f.booleans.false}`);
  if (f.timestampRange) notes.push(`${f.timestampRange[0]} → ${f.timestampRange[1]}`);
  if (f.dynamicKeys) notes.push('**map with dynamic keys**');
  return notes.join('; ');
}

function schemaTable(schema) {
  if (!schema || schema.fields.length === 0) return '_No fields sampled._\n';
  const rows = schema.fields.map((f) => {
    const types = Object.entries(f.types)
      .map(([t, n]) => (Object.keys(f.types).length > 1 ? `${t} (${n})` : t))
      .join(', ');
    return `| \`${f.path}\` | ${types} | ${f.presence}% | ${fieldNotes(f).replaceAll('|', '\\|')} |`;
  });
  return (
    ['| Field | Type | Present | Notes |', '| --- | --- | --- | --- |', ...rows].join('\n') + '\n'
  );
}

function renderSub(sub, parentPath, level) {
  const h = '#'.repeat(Math.min(level, 6));
  let md = `\n${h} Subcollection \`${parentPath}/{id}/${sub.name}\`\n\n`;
  md += `Found on ${sub.parentsWithIt} of ${sub.parentsChecked} parent docs checked. Sampled ${sub.schema?.sampledDocs ?? 0} docs.\n\n`;
  md += schemaTable(sub.schema);
  for (const nested of sub.subcollections)
    md += renderSub(nested, `${parentPath}/{id}/${sub.name}`, level + 1);
  return md;
}

function renderMarkdown(report) {
  let md = `# Firestore schema (introspected)\n\n`;
  md += `- Generated: ${report.generatedAt}\n- Project: \`${report.projectId}\`\n`;
  md += `- Sample size: up to ${report.options.limit} docs per collection, ${report.options.subLimit} per subcollection\n`;
  md += `- Read-only run. No document IDs or personal data are included; only types, formats and enum-like values.\n\n`;
  md += `## Collections\n\n| Collection | Docs (count) | Sampled | Doc ID format | Subcollections |\n| --- | --- | --- | --- | --- |\n`;
  for (const c of report.collections) {
    const ids = Object.keys(c.schema.docIdFormats).join(', ');
    md += `| \`${c.name}\` | ${c.count ?? '?'} | ${c.schema.sampledDocs} | ${ids} | ${c.subcollections.map((s) => `\`${s.name}\``).join(', ')} |\n`;
  }
  for (const c of report.collections) {
    md += `\n## \`${c.name}\`\n\n${c.count ?? '?'} documents, ${c.schema.sampledDocs} sampled.\n\n`;
    md += schemaTable(c.schema);
    for (const sub of c.subcollections) md += renderSub(sub, c.name, 3);
  }
  return md;
}

// ---------------------------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------------------------
/** Offline check: proves writes are blocked and shows how data is masked. Makes no network calls. */
async function selfTest() {
  blockWrites();
  const app = initializeApp({ projectId: 'self-test-offline' }, 'self-test');
  const db = getFirestore(app);
  const ref = db.collection('anything').doc('x');
  const attempts = {
    'doc.set': () => ref.set({ a: 1 }),
    'doc.update': () => ref.update({ a: 1 }),
    'doc.delete': () => ref.delete(),
    'doc.create': () => ref.create({ a: 1 }),
    'collection.add': () => db.collection('anything').add({ a: 1 }),
    'db.batch': () => db.batch(),
    'db.runTransaction': () => db.runTransaction(async () => {}),
    'db.bulkWriter': () => db.bulkWriter(),
    'db.recursiveDelete': () => db.recursiveDelete(ref),
  };
  let allBlocked = true;
  for (const [label, attempt] of Object.entries(attempts)) {
    try {
      await attempt();
      allBlocked = false;
      console.log(`  FAIL  ${label} was NOT blocked`);
    } catch (err) {
      const ok = String(err.message).startsWith('READ-ONLY MODE');
      allBlocked &&= ok;
      console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label} -> ${err.message}`);
    }
  }

  const stats = new SchemaStats();
  stats.addDoc('AbCdEfGhIjKlMnOpQrSt', {
    name: 'Rahul Sharma',
    email: 'rahul@example.com',
    mobile: '+919876543210',
    price: 800,
    active: true,
    createdAt: Timestamp.fromDate(new Date('2026-03-04')),
    timeSlots: [
      {
        timeSlot: '9 AM - 10 AM',
        monthSlot: '23 May',
        daySlot: 'Fri',
        status: 'confirmed',
        userUid: 'u1',
      },
      {
        timeSlot: '10 AM - 11 AM',
        monthSlot: '24 May',
        daySlot: 'Sat',
        status: 'blocked',
        price: 750.5,
      },
    ],
  });
  // Free-text field containing a name, plus a repeated enum value: only `Welcome bonus` may appear.
  for (const reason of ['Welcome bonus', 'Welcome bonus', 'Referred Priya Deshmukh']) {
    stats.addDoc('loyaltyDoc', { label: reason, fbtrace_id: 'AN84BQoPVw', turfId: 'abc' });
  }
  const md = schemaTable(stats.toJSON());
  const leaked = ['Rahul', 'rahul@example.com', '9876543210', 'AbCdEf', 'Priya', 'AN84'].filter(
    (v) => md.includes(v),
  );
  console.log(`\n${md}`);
  console.log(
    leaked.length
      ? `  FAIL  leaked values: ${leaked.join(', ')}`
      : '  ok    no personal values in output',
  );
  process.exit(allBlocked && leaked.length === 0 ? 0 : 1);
}

async function main() {
  if (process.argv.includes('--self-test')) return selfTest();

  const { values } = parseArgs({
    options: {
      key: { type: 'string' },
      sample: { type: 'string', default: '200' },
      'sub-sample': { type: 'string', default: '20' },
      'sub-parents': { type: 'string', default: '10' },
      out: { type: 'string', default: 'docs' },
    },
  });
  if (!values.key) {
    console.error('Usage: node scripts/introspect-firestore.js --key <service-account.json>');
    process.exit(1);
  }

  blockWrites();
  console.log('Write APIs blocked. Running in READ-ONLY mode.\n');

  const serviceAccount = JSON.parse(fs.readFileSync(path.resolve(values.key), 'utf8'));
  const app = initializeApp({ credential: cert(serviceAccount) }, 'introspect-readonly');
  const db = getFirestore(app);

  const opts = {
    limit: Number(values.sample),
    subLimit: Number(values['sub-sample']),
    subParents: Number(values['sub-parents']),
  };

  const collections = [];
  for (const ref of await db.listCollections()) {
    const result = await introspectGroup(ref.id, [ref], opts, 0);
    result.count = await countDocs(ref);
    collections.push(result);
  }
  collections.sort((a, b) => a.name.localeCompare(b.name));

  const report = {
    generatedAt: new Date().toISOString(),
    projectId: serviceAccount.project_id,
    options: opts,
    collections,
  };

  fs.mkdirSync(values.out, { recursive: true });
  fs.writeFileSync(path.join(values.out, 'db-schema.json'), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(values.out, 'db-schema.md'), renderMarkdown(report));
  console.log(`\nDone. Wrote ${values.out}/db-schema.md and ${values.out}/db-schema.json`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
