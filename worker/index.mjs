// VeriDoc AI — Cloudflare Workers Edge API + D1 + Static Assets
// Mirrors the FastAPI Milestone 1–3 contract on same-origin /api/v1/* for zero-cost global live demos.

const VALID_ROLES = new Set(['OWNER', 'REVIEWER', 'VIEWER']);
const RRF_K = 60;
const VECTOR_DIM = 128;
const MATH_TOLERANCE = 1.0;
const LOW_CONF_THRESHOLD = 0.8;
const STOPWORDS = new Set([
  'là', 'và', 'của', 'cho', 'trong', 'với', 'các', 'một', 'những', 'được', 'này', 'đó',
  'như', 'khi', 'để', 'từ', 'tại', 'về', 'có', 'không', 'hay', 'hoặc', 'nhưng', 'vì',
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'were', 'what', 'how',
  'which', 'where', 'who', 'does', 'about', 'into', 'your', 'can', 'will', 'gì', 'nào', 'ai',
]);

let schemaReadyPromise = null;

function nowIso() {
  return new Date().toISOString();
}

function shortId(prefix) {
  return `${prefix}-${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function stripAccents(text) {
  return text
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '');
}

function tokenize(text) {
  const raw = String(text || '').toLowerCase().match(/[a-z0-9à-ỹ]+/gi) || [];
  const out = [];
  for (const t of raw) {
    if (t.length <= 1 || STOPWORDS.has(t)) continue;
    out.push(t);
    const ascii = stripAccents(t);
    if (ascii !== t && ascii.length > 1 && !STOPWORDS.has(ascii)) out.push(ascii);
  }
  return out;
}

function fnv1a(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function embedText(text) {
  const vec = new Array(VECTOR_DIM).fill(0);
  const normText = stripAccents(String(text || '').toLowerCase());
  const feats = tokenize(text);
  for (let i = 0; i < normText.length - 3; i += 3) {
    feats.push(normText.slice(i, i + 4));
  }
  for (const f of feats) {
    const h = fnv1a(f);
    vec[h % VECTOR_DIM] += (h & 256) ? 1 : -1;
  }
  const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0)) || 1;
  return vec.map((v) => Math.round((v / norm) * 100000) / 100000);
}

function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

function chunkPages(pages) {
  const out = [];
  let idx = 0;
  const CHUNK_SIZE = 550;
  const OVERLAP = 60;
  for (const p of pages) {
    const text = String(p.text || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    if (text.length <= CHUNK_SIZE) {
      out.push({ page_number: p.page_number, chunk_index: idx++, content: text });
      continue;
    }
    let start = 0;
    while (start < text.length) {
      let end = Math.min(text.length, start + CHUNK_SIZE);
      if (end < text.length) {
        const sp = text.lastIndexOf(' ', end);
        if (sp > start + CHUNK_SIZE / 2) end = sp;
      }
      const snippet = text.slice(start, end).trim();
      if (snippet.length >= 20) {
        out.push({ page_number: p.page_number, chunk_index: idx++, content: snippet });
      }
      if (end >= text.length) break;
      start = Math.max(end - OVERLAP, start + 1);
    }
  }
  return out;
}

async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function canonicalJson(val) {
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return '[' + val.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(val).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(val[k])).join(',') + '}';
}

async function signWebhook(payload, secret) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret || 'veridoc-edge-demo-hmac-secret'),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(canonicalJson(payload)));
  return 'sha256=' + [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function fmtMoney(v, cur = 'VND') {
  return cur.toUpperCase() === 'VND' ? `${Math.round(v).toLocaleString('en-US')} VND` : `${v.toFixed(2)} ${cur}`;
}

function parseNumber(raw) {
  let c = String(raw || '').trim().replace(/\s+/g, '').replace(/(vnd|đ|usd|eur)/gi, '');
  if (!c) return 0;
  if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(c)) return Number(c.replace(/\./g, '').replace(',', '.')) || 0;
  if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(c)) return Number(c.replace(/,/g, '')) || 0;
  return Number(c.replace(/,/g, '')) || 0;
}

function classifyDocument(pages) {
  const sample = pages.slice(0, 6).map((p) => p.text).join('\n').toLowerCase();
  const count = (pats) => pats.reduce((n, r) => n + (r.test(sample) ? 1 : 0), 0);
  const inv = count([/hóa đơn/, /invoice/, /mã số thuế/, /tax\s*id/, /tạm tính/, /subtotal/, /\bvat\b/, /tổng cộng/]);
  const con = count([/hợp đồng/, /contract/, /bên\s*a/, /bên\s*b/, /điều khoản/, /agreement/]);
  const rep = count([/đồ án/, /báo cáo/, /chương\s+\d+/, /mục lục/, /tài liệu tham khảo/, /abstract/, /webxr/]);
  if (rep >= 2 && rep >= inv) return 'REPORT';
  if (con >= 2 && con >= inv) return 'CONTRACT';
  if (inv >= 2) return 'INVOICE';
  return 'GENERAL';
}

function extractLocal(pages) {
  const started = Date.now();
  const docType = classifyDocument(pages);
  const fullText = pages.map((p) => p.text).join('\n\n');

  if (docType !== 'INVOICE') {
    const lines = pages[0].text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const title =
      lines.find((l) => l.length >= 6 && !/^(trường|khoa|đồ án|cộng hòa|sinh viên|\d{1,2}:\d{2}|https?:\/\/)/i.test(l)) ||
      lines[0] ||
      'Document';
    const sections = [];
    const seenSec = new Set();
    for (const p of pages) {
      for (const ln of p.text.split(/\r?\n/)) {
        const s = ln.trim();
        if (
          s.length >= 4 &&
          s.length <= 95 &&
          !/^https?:\/\//i.test(s) &&
          /^(CHƯƠNG\s+\d+|MỤC LỤC|LỜI CẢM ƠN|PHỤ LỤC|TÀI LIỆU THAM KHẢO|ĐIỀU\s+\d+|CÁCH\s+\d+\s*:|LƯU Ý|MỘT SỐ LƯU Ý|\d+\.\s+[A-ZÀ-Ỹ])/i.test(s)
        ) {
          const key = s.toLowerCase();
          if (!seenSec.has(key)) {
            seenSec.add(key);
            sections.push({ title: s, page_number: p.page_number });
          }
          if (sections.length >= 30) break;
        }
      }
      if (sections.length >= 30) break;
    }
    const urls = [...new Set(fullText.match(/https?:\/\/[^\s)\]>]+/g) || [])].slice(0, 15);
    const words = (fullText.match(/\S+/g) || []).length;
    const readable = pages.filter((p) => p.text.trim() && !p.text.startsWith('[Page ')).length;
    const summaryText = fullText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length >= 25 && !/^https?:\/\//i.test(l))
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 360);
    const summary = summaryText || fullText.replace(/\s+/g, ' ').trim().slice(0, 320);
    return {
      model_name: 'edge-doc-classifier-v1',
      latency_ms: Math.max(12, Date.now() - started + 15),
      token_usage: {
        input_tokens: Math.max(50, Math.floor(fullText.length / 4)),
        output_tokens: 140,
        total_tokens: Math.max(50, Math.floor(fullText.length / 4)) + 140,
      },
      extracted: {
        document_type: docType,
        document_meta: {
          title,
          organization: lines.find((l) => /đại học|company|công ty|khoa/i.test(l)) || '',
          authors: [],
          document_date: (fullText.match(/20\d{2}-\d{2}-\d{2}|tháng\s+\d{1,2}\s+năm\s+\d{4}/i) || [''])[0],
          summary,
          sections,
          urls,
          word_count: words,
          readable_pages: readable,
          total_pages: pages.length,
        },
        vendor_name: '',
        vendor_tax_id: '',
        invoice_number: '',
        issue_date: '',
        due_date: '',
        currency: 'VND',
        line_items: [],
        subtotal: 0,
        tax_rate: 0,
        tax_amount: 0,
        total_amount: 0,
        field_confidences: { document_type: 0.94, title: 0.9, sections: sections.length ? 0.88 : 0.65 },
        evidence_pages: { title: 1, sections: sections[0]?.page_number || 1 },
      },
    };
  }

  const find = (re) => {
    for (const p of pages) {
      const m = p.text.match(re);
      if (m && m[1]) return { val: m[1].trim(), page: p.page_number };
    }
    return { val: '', page: 1 };
  };
  const vendor = find(/(?:nhà cung cấp|vendor|seller|công ty|supplier)\s*[:\-]\s*(.+)/i);
  const taxId = find(/(?:mã số thuế|mst|tax\s*id|vat\s*no)\s*[:\-]\s*([0-9A-Za-z\-]{8,20})/i);
  const invNo = find(/(?:số hóa đơn|số hđ|invoice\s*(?:no|number|#))\s*[:\-]\s*([A-Za-z0-9\-/]+)/i);
  const issueDate = find(/(?:ngày lập|ngày hóa đơn|issue\s*date|date)\s*[:\-]\s*([0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{2}\/[0-9]{2}\/[0-9]{4})/i);
  const subtotal = find(/(?:tạm tính|cộng tiền hàng|subtotal)\s*[:\-]\s*([\d.,]+)/i);
  const taxAmt = find(/(?:tiền thuế(?:\s*gtgt|\s*vat)?|vat\s*(?:\(\d+%\))?|tax\s*amount)\s*[:\-]\s*([\d.,]+)/i);
  const total = find(/(?:tổng cộng|tổng thanh toán|grand\s*total|total\s*(?:amount|due)?)\s*[:\-]\s*([\d.,]+)/i);
  const taxRate = find(/(?:thuế suất|vat|tax)\s*(?:\(|[:\-]?\s*)(\d{1,2}(?:\.\d+)?)\s*%/i);

  const lineItems = [];
  const pipeRe = /^\s*(?:[-*•]|\d+[.)])?\s*([^|\n]{2,80}?)\s*\|\s*([\d.,]+)\s*\|\s*([\d.,]+)\s*\|\s*([\d.,]+)/gm;
  for (const p of pages) {
    let m;
    while ((m = pipeRe.exec(p.text)) !== null) {
      if (/^(mô tả|description|item|tên hàng)/i.test(m[1].trim())) continue;
      lineItems.push({
        description: m[1].trim(),
        quantity: parseNumber(m[2]),
        unit_price: parseNumber(m[3]),
        line_total: parseNumber(m[4]),
        page_number: p.page_number,
      });
    }
  }
  const subVal = subtotal.val ? parseNumber(subtotal.val) : lineItems.reduce((s, i) => s + i.line_total, 0);
  const taxVal = taxAmt.val ? parseNumber(taxAmt.val) : 0;
  const totVal = total.val ? parseNumber(total.val) : subVal + taxVal;

  return {
    model_name: 'edge-local-extractor-v1',
    latency_ms: Math.max(14, Date.now() - started + 18),
    token_usage: {
      input_tokens: Math.max(50, Math.floor(fullText.length / 4)),
      output_tokens: 165,
      total_tokens: Math.max(50, Math.floor(fullText.length / 4)) + 165,
    },
    extracted: {
      document_type: 'INVOICE',
      document_meta: null,
      vendor_name: vendor.val,
      vendor_tax_id: taxId.val,
      invoice_number: invNo.val,
      issue_date: issueDate.val,
      due_date: '',
      currency: /\bUSD\b|\$/.test(fullText) && !/\bVND\b/.test(fullText) ? 'USD' : 'VND',
      line_items: lineItems,
      subtotal: subVal,
      tax_rate: taxRate.val ? Number(taxRate.val) : 0,
      tax_amount: taxVal,
      total_amount: totVal,
      field_confidences: {
        vendor_name: vendor.val ? 0.94 : 0.3,
        vendor_tax_id: taxId.val ? 0.92 : 0.45,
        invoice_number: invNo.val ? 0.96 : 0.3,
        issue_date: issueDate.val ? 0.91 : 0.5,
        subtotal: subtotal.val ? 0.93 : 0.6,
        tax_amount: taxAmt.val ? 0.91 : 0.65,
        total_amount: total.val ? 0.95 : 0.4,
      },
      evidence_pages: {
        vendor_name: vendor.page,
        vendor_tax_id: taxId.page,
        invoice_number: invNo.page,
        issue_date: issueDate.page,
        subtotal: subtotal.page,
        tax_amount: taxAmt.page,
        total_amount: total.page,
      },
    },
  };
}

function reconcile(inv, dupId = null, dupReason = null) {
  const checks = [];
  if (inv.document_type && inv.document_type !== 'INVOICE') {
    const meta = inv.document_meta;
    checks.push({
      code: 'DOCUMENT_CLASSIFICATION',
      label: 'Auto document classification',
      status: 'PASS',
      expected: 'INVOICE / CONTRACT / REPORT / GENERAL',
      actual: inv.document_type,
      detail: `Detected as ${inv.document_type} — invoice VAT math rules skipped. Ready for RAG.`,
    });
    const ratio = meta ? meta.readable_pages / Math.max(meta.total_pages, 1) : 1;
    checks.push({
      code: 'TEXT_READABILITY',
      label: 'Embedded text readability',
      status: ratio >= 0.8 ? 'PASS' : 'WARNING',
      expected: '≥ 80% readable',
      actual: meta ? `${meta.readable_pages}/${meta.total_pages} pages` : '1/1',
      detail: ratio >= 0.8 ? 'Document text extracted cleanly across pages.' : 'Some pages appear image-only.',
    });
    checks.push({
      code: 'METADATA_COMPLETENESS',
      label: 'Title & structure extraction',
      status: meta?.title ? 'PASS' : 'WARNING',
      expected: 'Title + sections',
      actual: meta ? `${meta.sections.length} section(s), ${meta.word_count} words` : 'Missing',
      detail: meta?.title ? 'Extracted title and outline sections linked to source pages.' : 'Title not detected.',
    });
    checks.push({
      code: 'DUPLICATE_CHECK',
      label: 'Tenant-scoped duplicate detection',
      status: dupId ? 'ERROR' : 'PASS',
      expected: 'Unique SHA-256 within org',
      actual: dupId ? `Duplicate of ${dupId}` : 'Unique in workspace',
      detail: dupReason || (dupId ? `Matches ${dupId}.` : 'No duplicate hash found inside this tenant.'),
    });
    const sts = new Set(checks.map((c) => c.status));
    return {
      overall_status: sts.has('ERROR') ? 'ERROR' : sts.has('WARNING') ? 'WARNING' : 'PASS',
      checks,
      math_diff: 0,
      is_duplicate: Boolean(dupId),
      duplicate_of_document_id: dupId,
    };
  }

  const cur = inv.currency || 'VND';
  const missing = [];
  if (!String(inv.vendor_name || '').trim()) missing.push('vendor_name');
  if (!String(inv.invoice_number || '').trim()) missing.push('invoice_number');
  if (!(Number(inv.total_amount) > 0)) missing.push('total_amount (> 0)');
  checks.push({
    code: 'REQUIRED_FIELDS',
    label: 'Required invoice fields',
    status: missing.length ? 'ERROR' : 'PASS',
    expected: 'vendor_name, invoice_number, total_amount > 0',
    actual: missing.length ? `Missing: ${missing.join(', ')}` : 'All present',
    detail: missing.length ? `Missing required fields: ${missing.join(', ')}.` : 'Core invoice header fields extracted.',
  });

  const items = inv.line_items || [];
  if (items.length) {
    const bad = items.filter((i) => Math.abs(i.quantity * i.unit_price - i.line_total) > MATH_TOLERANCE);
    checks.push({
      code: 'LINE_ITEM_ARITHMETIC',
      label: 'Line item qty × unit price',
      status: bad.length ? 'ERROR' : 'PASS',
      expected: 'qty × unit_price = line_total',
      actual: bad.length ? `${bad.length} mismatch(es)` : 'All lines match',
      detail: bad.length ? `${bad.length} line item(s) fail arithmetic check.` : `All ${items.length} line items match.`,
    });
    const sum = items.reduce((s, i) => s + Number(i.line_total || 0), 0);
    const diff = Number(inv.subtotal || 0) - sum;
    checks.push({
      code: 'SUBTOTAL_MATCH',
      label: 'Sum of line items = Subtotal',
      status: Math.abs(diff) <= MATH_TOLERANCE ? 'PASS' : 'ERROR',
      expected: fmtMoney(sum, cur),
      actual: fmtMoney(Number(inv.subtotal || 0), cur),
      detail: Math.abs(diff) <= MATH_TOLERANCE ? 'Line sum matches subtotal.' : `Differs by ${fmtMoney(diff, cur)}.`,
    });
  }

  const expectedTotal = Number(inv.subtotal || 0) + Number(inv.tax_amount || 0);
  const totDiff = Number(inv.total_amount || 0) - expectedTotal;
  checks.push({
    code: 'GRAND_TOTAL_MATCH',
    label: 'Subtotal + Tax = Grand Total',
    status: Math.abs(totDiff) <= MATH_TOLERANCE ? 'PASS' : 'ERROR',
    expected: fmtMoney(expectedTotal, cur),
    actual: fmtMoney(Number(inv.total_amount || 0), cur),
    detail: Math.abs(totDiff) <= MATH_TOLERANCE ? 'Subtotal plus tax equals grand total.' : `Differs by ${fmtMoney(totDiff, cur)}.`,
  });

  checks.push({
    code: 'DUPLICATE_CHECK',
    label: 'Tenant-scoped duplicate detection',
    status: dupId ? 'ERROR' : 'PASS',
    expected: 'Unique SHA-256 & invoice #',
    actual: dupId ? `Duplicate of ${dupId}` : 'Unique in workspace',
    detail: dupReason || (dupId ? `Matches ${dupId}.` : 'No duplicate hash or invoice number in this tenant.'),
  });

  const lowConf = Object.entries(inv.field_confidences || {})
    .filter(([, v]) => Number(v) < LOW_CONF_THRESHOLD)
    .map(([k, v]) => `${k} (${Math.round(Number(v) * 100)}%)`);
  checks.push({
    code: 'CONFIDENCE_THRESHOLD',
    label: 'Extraction confidence ≥ 80%',
    status: lowConf.length ? 'WARNING' : 'PASS',
    expected: 'All fields ≥ 80%',
    actual: lowConf.length ? lowConf.join(', ') : 'All high confidence',
    detail: lowConf.length ? 'Verify low-confidence fields against source page.' : 'All fields meet threshold.',
  });

  const sts = new Set(checks.map((c) => c.status));
  return {
    overall_status: sts.has('ERROR') ? 'ERROR' : sts.has('WARNING') ? 'WARNING' : 'PASS',
    checks,
    math_diff: totDiff,
    is_duplicate: Boolean(dupId),
    duplicate_of_document_id: dupId,
  };
}

async function ensureSchema(db, env) {
  if (!schemaReadyPromise) {
    schemaReadyPromise = (async () => {
      const statements = [
        `CREATE TABLE IF NOT EXISTS organizations (id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, description TEXT NOT NULL)`,
        `CREATE TABLE IF NOT EXISTS documents (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, filename TEXT NOT NULL, mime_type TEXT NOT NULL, sha256_hash TEXT NOT NULL, page_count INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL, uploaded_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
        `CREATE TABLE IF NOT EXISTS document_pages (document_id TEXT NOT NULL, page_number INTEGER NOT NULL, text TEXT NOT NULL, PRIMARY KEY (document_id, page_number))`,
        `CREATE TABLE IF NOT EXISTS document_jobs (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, document_id TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE, stage TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 3, last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
        `CREATE TABLE IF NOT EXISTS extractions (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, document_id TEXT NOT NULL UNIQUE, model_name TEXT NOT NULL, extracted_json TEXT NOT NULL, reconciliation_json TEXT NOT NULL, confidence_avg REAL NOT NULL, latency_ms INTEGER NOT NULL, token_usage_json TEXT NOT NULL, human_corrected INTEGER NOT NULL DEFAULT 0, approved_by TEXT, approved_at TEXT, updated_at TEXT NOT NULL)`,
        `CREATE TABLE IF NOT EXISTS eval_feedback (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, document_id TEXT NOT NULL, field_name TEXT NOT NULL, ai_value TEXT, human_value TEXT, corrected_by TEXT NOT NULL, created_at TEXT NOT NULL)`,
        `CREATE TABLE IF NOT EXISTS webhook_deliveries (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, document_id TEXT NOT NULL, event_type TEXT NOT NULL, target_url TEXT NOT NULL, payload_json TEXT NOT NULL, signature_hmac TEXT NOT NULL, http_status INTEGER NOT NULL, attempts INTEGER NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL)`,
        `CREATE TABLE IF NOT EXISTS document_chunks (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, document_id TEXT NOT NULL, page_number INTEGER NOT NULL, chunk_index INTEGER NOT NULL, content TEXT NOT NULL, vector_json TEXT NOT NULL)`,
      ];
      await db.batch(statements.map((sql) => db.prepare(sql)));
      const row = await db.prepare('SELECT COUNT(*) as c FROM organizations').first();
      if (!row || Number(row.c) === 0) {
        await seedSandbox(db, env);
      }
    })().catch((err) => {
      schemaReadyPromise = null;
      throw err;
    });
  }
  await schemaReadyPromise;
}

async function replaceChunks(db, orgId, docId, pages) {
  await db.prepare('DELETE FROM document_chunks WHERE org_id = ? AND document_id = ?').bind(orgId, docId).run();
  const chunks = chunkPages(pages);
  if (!chunks.length) return;
  const stmts = chunks.map((c) =>
    db
      .prepare(
        'INSERT INTO document_chunks (id, org_id, document_id, page_number, chunk_index, content, vector_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(shortId('chk'), orgId, docId, c.page_number, c.chunk_index, c.content, JSON.stringify(embedText(c.content))),
  );
  // Batch in chunks of 50 to respect D1 parameter limits
  for (let i = 0; i < stmts.length; i += 50) {
    await db.batch(stmts.slice(i, i + 50));
  }
}

async function seedDoc(db, { id, orgId, filename, pages, extracted, status, latency, tokens, approvedBy = null, now }) {
  const hash = await sha256Hex(new TextEncoder().encode(pages.map((p) => p.text).join('\f')));
  const rec = reconcile(extracted);
  const confVals = Object.values(extracted.field_confidences || {});
  const confAvg = confVals.length ? Math.round((confVals.reduce((s, v) => s + v, 0) / confVals.length) * 10000) / 10000 : 0;

  await db.batch([
    db.prepare('INSERT INTO documents (id, org_id, filename, mime_type, sha256_hash, page_count, status, uploaded_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(id, orgId, filename, 'application/pdf', hash, pages.length, status, 'seed-system', now, now),
    ...pages.map((p) => db.prepare('INSERT INTO document_pages (document_id, page_number, text) VALUES (?, ?, ?)').bind(id, p.page_number, p.text)),
    db.prepare('INSERT INTO document_jobs (id, org_id, document_id, idempotency_key, stage, status, attempts, max_attempts, last_error, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, 3, NULL, ?, ?)')
      .bind(`job-${id}`, orgId, id, `seed-${id}`, 'COMPLETED', 'COMPLETED', now, now),
    db.prepare('INSERT INTO extractions (id, org_id, document_id, model_name, extracted_json, reconciliation_json, confidence_avg, latency_ms, token_usage_json, human_corrected, approved_by, approved_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)')
      .bind(`ext-${id}`, orgId, id, 'edge-sandbox-v1', JSON.stringify(extracted), JSON.stringify(rec), confAvg, latency, JSON.stringify(tokens), approvedBy, approvedBy ? now : null, now),
  ]);
  await replaceChunks(db, orgId, id, pages);
}

async function seedSandbox(db, env) {
  const now = nowIso();
  await db.batch([
    db.prepare('INSERT INTO organizations (id, slug, name, description) VALUES (?, ?, ?, ?)')
      .bind('org-acme', 'acme-logistics', 'Acme Logistics VN', 'Multi-tenant sample workspace A'),
    db.prepare('INSERT INTO organizations (id, slug, name, description) VALUES (?, ?, ?, ?)')
      .bind('org-saigon', 'saigon-plastic', 'Saigon Plastic Co.', 'Multi-tenant sample workspace B'),
  ]);

  await seedDoc(db, {
    id: 'doc-acme-001',
    orgId: 'org-acme',
    filename: 'NV-2026-0142-packaging.pdf',
    status: 'READY',
    latency: 42,
    tokens: { input_tokens: 310, output_tokens: 195, total_tokens: 505 },
    now,
    pages: [
      { page_number: 1, text: 'HÓA ĐƠN GIÁ TRỊ GIA TĂNG\nNhà cung cấp: Công ty TNHH Bao Bì Nam Việt\nMã số thuế: 0314829104\nSố hóa đơn: INV-NV-2026-0142\nNgày lập: 2026-12-20\n- Ly nhựa PP 500ml (Thùng) | 10 | 380000 | 3800000\n- Ống hút trân châu bọc màng (Thùng) | 5 | 240000 | 1200000' },
      { page_number: 2, text: 'TỔNG HỢP THANH TOÁN\nTạm tính: 5000000\nThuế suất: 8%\nTiền thuế GTGT: 400000\nTổng cộng: 5400000\nGhi chú: Giao tại kho Thủ Đức, TP.HCM.' },
    ],
    extracted: {
      document_type: 'INVOICE', document_meta: null,
      vendor_name: 'Công ty TNHH Bao Bì Nam Việt', vendor_tax_id: '0314829104', invoice_number: 'INV-NV-2026-0142',
      issue_date: '2026-12-20', due_date: '2027-01-05', currency: 'VND',
      line_items: [
        { description: 'Ly nhựa PP 500ml (Thùng)', quantity: 10, unit_price: 380000, line_total: 3800000, page_number: 1 },
        { description: 'Ống hút trân châu bọc màng (Thùng)', quantity: 5, unit_price: 240000, line_total: 1200000, page_number: 1 },
      ],
      subtotal: 5000000, tax_rate: 8, tax_amount: 400000, total_amount: 5400000,
      field_confidences: { vendor_name: 0.97, vendor_tax_id: 0.96, invoice_number: 0.98, issue_date: 0.95, subtotal: 0.96, tax_amount: 0.94, total_amount: 0.98 },
      evidence_pages: { vendor_name: 1, vendor_tax_id: 1, invoice_number: 1, issue_date: 1, subtotal: 2, tax_amount: 2, total_amount: 2 },
    },
  });

  await seedDoc(db, {
    id: 'doc-acme-002',
    orgId: 'org-acme',
    filename: 'MK-2026-8891-freight-mismatch.pdf',
    status: 'READY',
    latency: 56,
    tokens: { input_tokens: 270, output_tokens: 188, total_tokens: 458 },
    now,
    pages: [
      { page_number: 1, text: 'COMMERCIAL INVOICE\nVendor: Mekong Cold Chain Services\nTax ID: 0319002411\nInvoice No: MK-2026-8891\nIssue Date: 2026-12-27\n- Refrigerated container haulage | 2 | 1500000 | 3000000\n- Cold storage surcharge | 4 | 250000 | 1000000\nSubtotal: 4000000\nVAT (8%): 320000\nGrand Total: 4520000 <-- OCR misread 3 as 5' },
    ],
    extracted: {
      document_type: 'INVOICE', document_meta: null,
      vendor_name: 'Mekong Cold Chain Services', vendor_tax_id: '0319002411', invoice_number: 'MK-2026-8891',
      issue_date: '2026-12-27', due_date: '2027-01-10', currency: 'VND',
      line_items: [
        { description: 'Refrigerated container haulage', quantity: 2, unit_price: 1500000, line_total: 3000000, page_number: 1 },
        { description: 'Cold storage surcharge', quantity: 4, unit_price: 250000, line_total: 1000000, page_number: 1 },
      ],
      subtotal: 4000000, tax_rate: 8, tax_amount: 320000, total_amount: 4520000,
      field_confidences: { vendor_name: 0.94, vendor_tax_id: 0.91, invoice_number: 0.96, issue_date: 0.93, subtotal: 0.92, tax_amount: 0.89, total_amount: 0.62 },
      evidence_pages: { vendor_name: 1, vendor_tax_id: 1, invoice_number: 1, issue_date: 1, subtotal: 1, tax_amount: 1, total_amount: 1 },
    },
  });

  await seedDoc(db, {
    id: 'doc-acme-003',
    orgId: 'org-acme',
    filename: 'WEBXR-3D-Virtual-Zoo-Report.pdf',
    status: 'READY',
    latency: 39,
    tokens: { input_tokens: 480, output_tokens: 210, total_tokens: 690 },
    now,
    pages: [
      { page_number: 1, text: 'TRƯỜNG ĐẠI HỌC NGUYỄN TẤT THÀNH — KHOA CÔNG NGHỆ THÔNG TIN\nĐỒ ÁN CHUYÊN ĐỀ TỐT NGHIỆP\nWEBXR KHÁM PHÁ 10 LOÀI ĐỘNG VẬT 3D\nSinh viên thực hiện: Nguyễn Việt Hưng\nTP. HCM, tháng 12 năm 2026' },
      { page_number: 2, text: 'CHƯƠNG 1: TỔNG QUAN ĐỀ TÀI\nXây dựng ứng dụng WebXR sở thú ảo 3D bằng A-Frame 1.6.0 (Three.js), WebXR Device API, Draco WASM nén 10 mô hình động vật .glb và thuyết minh tiếng Việt bằng Web Speech API. Hoạt động 100% offline trên trình duyệt và kính VR.\nhttps://github.com/Hugz211104/WEB-XR\nhttps://web-xr.vhug.workers.dev/' },
    ],
    extracted: {
      document_type: 'REPORT',
      document_meta: {
        title: 'WEBXR KHÁM PHÁ 10 LOÀI ĐỘNG VẬT 3D',
        organization: 'TRƯỜNG ĐẠI HỌC NGUYỄN TẤT THÀNH — KHOA CÔNG NGHỆ THÔNG TIN',
        authors: ['Nguyễn Việt Hưng'],
        document_date: 'TP. HCM, tháng 12 năm 2026',
        summary: 'Xây dựng ứng dụng WebXR sở thú ảo 3D bằng A-Frame 1.6.0 (Three.js), Draco WASM nén 10 mô hình động vật .glb và thuyết minh tiếng Việt bằng Web Speech API.',
        sections: [
          { title: 'Cover & Thesis Info', page_number: 1 },
          { title: 'CHƯƠNG 1: TỔNG QUAN ĐỀ TÀI', page_number: 2 },
        ],
        urls: ['https://github.com/Hugz211104/WEB-XR', 'https://web-xr.vhug.workers.dev/'],
        word_count: 92,
        readable_pages: 2,
        total_pages: 2,
      },
      vendor_name: '', vendor_tax_id: '', invoice_number: '', issue_date: '2026-12', due_date: '', currency: 'VND',
      line_items: [], subtotal: 0, tax_rate: 0, tax_amount: 0, total_amount: 0,
      field_confidences: { document_type: 0.96, title: 0.95, sections: 0.92 },
      evidence_pages: { title: 1, sections: 2 },
    },
  });

  await seedDoc(db, {
    id: 'doc-saigon-001',
    orgId: 'org-saigon',
    filename: 'BM-2026-7710-pp-resin.pdf',
    status: 'APPROVED',
    latency: 38,
    tokens: { input_tokens: 240, output_tokens: 160, total_tokens: 400 },
    approvedBy: 'owner@saigon-plastic.vn',
    now,
    pages: [
      { page_number: 1, text: 'HÓA ĐƠN NHẬP NGUYÊN LIỆU\nNhà cung cấp: Công ty Nhựa Bình Minh Trading\nMã số thuế: 0301445566\nSố hóa đơn: BM-2026-7710\nNgày lập: 2026-12-28\n- Hạt nhựa PP nguyên sinh (Bao 25kg) | 20 | 850000 | 17000000\nTạm tính: 17000000\nThuế suất: 10%\nTiền thuế GTGT: 1700000\nTổng cộng: 18700000' },
    ],
    extracted: {
      document_type: 'INVOICE', document_meta: null,
      vendor_name: 'Công ty Nhựa Bình Minh Trading', vendor_tax_id: '0301445566', invoice_number: 'BM-2026-7710',
      issue_date: '2026-12-28', due_date: '2027-01-15', currency: 'VND',
      line_items: [{ description: 'Hạt nhựa PP nguyên sinh (Bao 25kg)', quantity: 20, unit_price: 850000, line_total: 17000000, page_number: 1 }],
      subtotal: 17000000, tax_rate: 10, tax_amount: 1700000, total_amount: 18700000,
      field_confidences: { vendor_name: 0.98, vendor_tax_id: 0.97, invoice_number: 0.99, issue_date: 0.97, subtotal: 0.98, tax_amount: 0.96, total_amount: 0.99 },
      evidence_pages: { vendor_name: 1, vendor_tax_id: 1, invoice_number: 1, issue_date: 1, subtotal: 1, tax_amount: 1, total_amount: 1 },
    },
  });

  const whPayload = {
    event: 'document.approved', org_id: 'org-saigon', document_id: 'doc-saigon-001',
    invoice_number: 'BM-2026-7710', vendor_name: 'Công ty Nhựa Bình Minh Trading', total_amount: 18700000, currency: 'VND',
  };
  await db.prepare(
    'INSERT INTO webhook_deliveries (id, org_id, document_id, event_type, target_url, payload_json, signature_hmac, http_status, attempts, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 200, 1, ?, ?)',
  ).bind(
    'wh-seed-001', 'org-saigon', 'doc-saigon-001', 'document.approved',
    'https://plastistock.pages.dev/api/webhooks/veridoc', JSON.stringify(whPayload),
    await signWebhook(whPayload, env.WEBHOOK_SIGNING_SECRET), 'DELIVERED', now,
  ).run();
}

async function getDocDetail(db, orgId, docId) {
  const r = await db.prepare('SELECT * FROM documents WHERE id = ? AND org_id = ?').bind(docId, orgId).first();
  if (!r) return null;
  const [pagesRes, jobsRes, extRow] = await Promise.all([
    db.prepare('SELECT page_number, text FROM document_pages WHERE document_id = ? ORDER BY page_number').bind(docId).all(),
    db.prepare('SELECT * FROM document_jobs WHERE document_id = ? AND org_id = ? ORDER BY created_at DESC').bind(docId, orgId).all(),
    db.prepare('SELECT * FROM extractions WHERE document_id = ? AND org_id = ?').bind(docId, orgId).first(),
  ]);
  const extracted = extRow ? JSON.parse(extRow.extracted_json) : null;
  const reconciliation = extRow ? JSON.parse(extRow.reconciliation_json) : null;
  const docType = extracted?.document_type || 'INVOICE';
  const displayTitle =
    docType !== 'INVOICE' && extracted?.document_meta?.title
      ? extracted.document_meta.title
      : extracted?.vendor_name || r.filename;

  return {
    id: r.id, org_id: r.org_id, filename: r.filename, mime_type: r.mime_type, sha256_hash: r.sha256_hash,
    page_count: r.page_count, status: r.status, uploaded_by: r.uploaded_by,
    document_type: docType, display_title: displayTitle,
    reconciliation_status: reconciliation?.overall_status || null,
    confidence_avg: extRow ? extRow.confidence_avg : null,
    latency_ms: extRow ? extRow.latency_ms : null,
    model_name: extRow ? extRow.model_name : null,
    vendor_name: extracted?.vendor_name || null,
    invoice_number: extracted?.invoice_number || null,
    total_amount: docType === 'INVOICE' ? (extracted?.total_amount ?? null) : null,
    currency: extracted?.currency || 'VND',
    human_corrected: extRow ? Boolean(extRow.human_corrected) : false,
    created_at: r.created_at, updated_at: r.updated_at,
    pages: pagesRes.results || [],
    jobs: jobsRes.results || [],
    extraction: extRow
      ? {
          id: extRow.id, document_id: extRow.document_id, model_name: extRow.model_name,
          extracted, reconciliation, confidence_avg: extRow.confidence_avg,
          latency_ms: extRow.latency_ms, token_usage: JSON.parse(extRow.token_usage_json),
          human_corrected: Boolean(extRow.human_corrected),
          approved_by: extRow.approved_by, approved_at: extRow.approved_at, updated_at: extRow.updated_at,
        }
      : null,
  };
}

async function handleApi(request, env, url) {
  const db = env.DB;
  await ensureSchema(db, env);

  const path = url.pathname;
  const method = request.method.toUpperCase();
  const orgId = (request.headers.get('X-Org-Id') || 'org-acme').trim();
  const role = (request.headers.get('X-User-Role') || 'OWNER').trim().toUpperCase();
  const userId = (request.headers.get('X-User-Id') || 'sandbox-user').trim();

  if (!VALID_ROLES.has(role)) return json({ detail: 'Invalid X-User-Role header.' }, 400);
  const canEdit = role === 'OWNER' || role === 'REVIEWER';

  if (path === '/api/v1/health' && method === 'GET') {
    return json({ status: 'ok', service: 'VeriDoc AI API', extractor_mode: 'cloudflare-edge-d1', model: 'edge-doc-classifier-v1' });
  }

  if (path === '/api/v1/orgs' && method === 'GET') {
    const res = await db.prepare('SELECT id, slug, name, description FROM organizations ORDER BY id').all();
    return json(res.results || []);
  }

  if (path === '/api/v1/documents' && method === 'GET') {
    const res = await db.prepare(
      `SELECT d.*, e.model_name, e.confidence_avg, e.latency_ms, e.extracted_json, e.reconciliation_json, e.human_corrected
       FROM documents d LEFT JOIN extractions e ON e.document_id = d.id WHERE d.org_id = ? ORDER BY d.created_at DESC`,
    ).bind(orgId).all();
    const list = (res.results || []).map((r) => {
      const ext = r.extracted_json ? JSON.parse(r.extracted_json) : {};
      const rec = r.reconciliation_json ? JSON.parse(r.reconciliation_json) : {};
      const docType = ext.document_type || 'INVOICE';
      return {
        id: r.id, org_id: r.org_id, filename: r.filename, mime_type: r.mime_type, sha256_hash: r.sha256_hash,
        page_count: r.page_count, status: r.status, uploaded_by: r.uploaded_by,
        document_type: docType,
        display_title: docType !== 'INVOICE' && ext.document_meta?.title ? ext.document_meta.title : (ext.vendor_name || r.filename),
        reconciliation_status: rec.overall_status || null,
        confidence_avg: r.confidence_avg, latency_ms: r.latency_ms, model_name: r.model_name,
        vendor_name: ext.vendor_name || null, invoice_number: ext.invoice_number || null,
        total_amount: docType === 'INVOICE' ? (ext.total_amount ?? null) : null,
        currency: ext.currency || 'VND', human_corrected: Boolean(r.human_corrected),
        created_at: r.created_at, updated_at: r.updated_at,
      };
    });
    return json(list);
  }

  if (path === '/api/v1/documents' && method === 'POST') {
    if (!canEdit) return json({ detail: 'Forbidden: VIEWER role has read-only access.' }, 403);
    const form = await request.formData();
    const file = form.get('file');
    if (!file || typeof file === 'string') return json({ detail: 'Missing file upload.' }, 400);
    const filename = file.name || 'document.txt';
    const rawBytes = await file.arrayBuffer();
    if (!rawBytes.byteLength) return json({ detail: 'Uploaded file is empty.' }, 400);
    if (rawBytes.byteLength > 5 * 1024 * 1024) return json({ detail: 'Edge demo limit: 5 MB max.' }, 413);

    const idemKey = (request.headers.get('Idempotency-Key') || '').trim() || `idem-${crypto.randomUUID()}`;
    const existing = await db.prepare('SELECT document_id, org_id FROM document_jobs WHERE idempotency_key = ?').bind(idemKey).first();
    if (existing) {
      if (existing.org_id !== orgId) return json({ detail: 'Idempotency-Key belongs to another org.' }, 409);
      return json(await getDocDetail(db, orgId, existing.document_id), 201);
    }

    const sha = await sha256Hex(rawBytes);
    let pages = null;
    const rawParsedPages = form.get('parsed_pages');
    if (typeof rawParsedPages === 'string' && rawParsedPages.trim()) {
      try {
        const parsed = JSON.parse(rawParsedPages);
        if (Array.isArray(parsed) && parsed.length > 0) {
          pages = parsed
            .slice(0, 300)
            .map((p, idx) => ({
              page_number: Number(p?.page_number) || idx + 1,
              text: String(p?.text ?? '').trim() || `[Page ${idx + 1}: no embedded text detected]`,
            }));
        }
      } catch {
        pages = null;
      }
    }

    if (!pages) {
      if (filename.toLowerCase().endsWith('.pdf')) {
        // Never decode binary FlateDecode PDF streams as UTF-8 text (prevents %PDF-1.4 garbage).
        pages = [{
          page_number: 1,
          text: `[Page 1: Compressed PDF "${filename}" (${Math.round(rawBytes.byteLength / 1024)} KB) — upload via the VeriDoc Web UI (client-side PDF.js) or use the FastAPI backend (pypdf / Gemini API) for full text extraction.]`,
        }];
      } else {
        const txt = new TextDecoder('utf-8').decode(rawBytes).trim();
        const parts = txt.includes('\f') ? txt.split('\f').map((s) => s.trim()).filter(Boolean) : [txt];
        pages = parts.map((text, idx) => ({ page_number: idx + 1, text }));
      }
    }

    const result = extractLocal(pages);
    const docId = shortId('doc');
    const dupRow = await db.prepare('SELECT id, filename FROM documents WHERE org_id = ? AND sha256_hash = ? LIMIT 1').bind(orgId, sha).first();
    const rec = reconcile(result.extracted, dupRow?.id || null, dupRow ? `Duplicate SHA-256 of ${dupRow.filename}` : null);
    const confVals = Object.values(result.extracted.field_confidences || {});
    const confAvg = confVals.length ? Math.round((confVals.reduce((s, v) => s + v, 0) / confVals.length) * 10000) / 10000 : 0;
    const now = nowIso();

    await db.batch([
      db.prepare('INSERT INTO documents (id, org_id, filename, mime_type, sha256_hash, page_count, status, uploaded_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(docId, orgId, filename, file.type || 'text/plain', sha, pages.length, 'READY', userId, now, now),
      ...pages.map((p) => db.prepare('INSERT INTO document_pages (document_id, page_number, text) VALUES (?, ?, ?)').bind(docId, p.page_number, p.text)),
      db.prepare('INSERT INTO document_jobs (id, org_id, document_id, idempotency_key, stage, status, attempts, max_attempts, last_error, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, 3, NULL, ?, ?)')
        .bind(shortId('job'), orgId, docId, idemKey, 'COMPLETED', 'COMPLETED', now, now),
      db.prepare('INSERT INTO extractions (id, org_id, document_id, model_name, extracted_json, reconciliation_json, confidence_avg, latency_ms, token_usage_json, human_corrected, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)')
        .bind(shortId('ext'), orgId, docId, result.model_name, JSON.stringify(result.extracted), JSON.stringify(rec), confAvg, result.latency_ms, JSON.stringify(result.token_usage), now),
    ]);
    await replaceChunks(db, orgId, docId, pages);
    return json(await getDocDetail(db, orgId, docId), 201);
  }

  const docMatch = path.match(/^\/api\/v1\/documents\/([^/]+)$/);
  if (docMatch) {
    const docId = decodeURIComponent(docMatch[1]);
    if (method === 'GET') {
      const detail = await getDocDetail(db, orgId, docId);
      return detail ? json(detail) : json({ detail: 'Document not found.' }, 404);
    }
    if (method === 'DELETE') {
      if (!canEdit) return json({ detail: 'Forbidden: VIEWER role cannot delete.' }, 403);
      const del = await db.prepare('DELETE FROM documents WHERE id = ? AND org_id = ?').bind(docId, orgId).run();
      if (!del.meta?.changes) return json({ detail: 'Document not found.' }, 404);
      await db.batch([
        db.prepare('DELETE FROM document_pages WHERE document_id = ?').bind(docId),
        db.prepare('DELETE FROM document_chunks WHERE document_id = ? AND org_id = ?').bind(docId, orgId),
        db.prepare('DELETE FROM extractions WHERE document_id = ? AND org_id = ?').bind(docId, orgId),
        db.prepare('DELETE FROM document_jobs WHERE document_id = ? AND org_id = ?').bind(docId, orgId),
      ]);
      return json({ deleted: true, id: docId });
    }
  }

  const extMatch = path.match(/^\/api\/v1\/documents\/([^/]+)\/extraction$/);
  if (extMatch && method === 'PATCH') {
    if (!canEdit) return json({ detail: 'Forbidden: VIEWER role cannot edit.' }, 403);
    const docId = decodeURIComponent(extMatch[1]);
    const detail = await getDocDetail(db, orgId, docId);
    if (!detail?.extraction) return json({ detail: 'Extraction not found.' }, 404);
    const body = await request.json();
    const oldExt = detail.extraction.extracted;
    const newExt = body.extracted;
    const now = nowIso();
    let changed = false;
    const fbStmts = [];
    for (const f of ['vendor_name', 'vendor_tax_id', 'invoice_number', 'issue_date', 'subtotal', 'tax_amount', 'total_amount']) {
      if (String(oldExt[f] ?? '') !== String(newExt[f] ?? '')) {
        changed = true;
        newExt.field_confidences = { ...(newExt.field_confidences || {}), [f]: 1.0 };
        fbStmts.push(
          db.prepare('INSERT INTO eval_feedback (id, org_id, document_id, field_name, ai_value, human_value, corrected_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
            .bind(shortId('fb'), orgId, docId, f, String(oldExt[f] ?? ''), String(newExt[f] ?? ''), userId, now),
        );
      }
    }
    const rec = reconcile(newExt);
    const confVals = Object.values(newExt.field_confidences || {});
    const confAvg = confVals.length ? Math.round((confVals.reduce((s, v) => s + Number(v), 0) / confVals.length) * 10000) / 10000 : 1;
    await db.batch([
      ...fbStmts,
      db.prepare('UPDATE extractions SET extracted_json = ?, reconciliation_json = ?, confidence_avg = ?, human_corrected = CASE WHEN ? THEN 1 ELSE human_corrected END, updated_at = ? WHERE document_id = ? AND org_id = ?')
        .bind(JSON.stringify(newExt), JSON.stringify(rec), confAvg, changed ? 1 : 0, now, docId, orgId),
      db.prepare("UPDATE documents SET status = 'READY', updated_at = ? WHERE id = ? AND org_id = ?").bind(now, docId, orgId),
    ]);
    return json(await getDocDetail(db, orgId, docId));
  }

  const appMatch = path.match(/^\/api\/v1\/documents\/([^/]+)\/approve$/);
  if (appMatch && method === 'POST') {
    if (!canEdit) return json({ detail: 'Forbidden: VIEWER role cannot approve.' }, 403);
    const docId = decodeURIComponent(appMatch[1]);
    const body = await request.json().catch(() => ({}));
    const detail = await getDocDetail(db, orgId, docId);
    if (!detail?.extraction) return json({ detail: 'Extraction not found.' }, 404);
    if (detail.extraction.reconciliation.overall_status === 'ERROR') {
      if (!body.force_override) return json({ detail: 'Reconciliation has ERROR checks.' }, 409);
      if (role !== 'OWNER') return json({ detail: 'Only OWNER can force-override errors.' }, 403);
    }
    const now = nowIso();
    const ext = detail.extraction.extracted;
    const payload = {
      event: 'document.approved', org_id: orgId, document_id: docId,
      invoice_number: ext.invoice_number, vendor_name: ext.vendor_name,
      total_amount: ext.total_amount, currency: ext.currency,
      force_override: Boolean(body.force_override), approved_by: `${role}:${userId}`, approved_at: now,
    };
    const sig = await signWebhook(payload, env.WEBHOOK_SIGNING_SECRET);
    const whId = shortId('wh');
    const targetUrl = 'https://plastistock.pages.dev/api/webhooks/veridoc';
    await db.batch([
      db.prepare("UPDATE documents SET status = 'APPROVED', updated_at = ? WHERE id = ? AND org_id = ?").bind(now, docId, orgId),
      db.prepare('UPDATE extractions SET approved_by = ?, approved_at = ?, updated_at = ? WHERE document_id = ? AND org_id = ?').bind(`${role}:${userId}`, now, now, docId, orgId),
      db.prepare('INSERT INTO webhook_deliveries (id, org_id, document_id, event_type, target_url, payload_json, signature_hmac, http_status, attempts, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 200, 1, ?, ?)')
        .bind(whId, orgId, docId, 'document.approved', targetUrl, JSON.stringify(payload), sig, 'DELIVERED', now),
    ]);
    return json({
      document: await getDocDetail(db, orgId, docId),
      webhook_delivery: { id: whId, org_id: orgId, document_id: docId, event_type: 'document.approved', target_url: targetUrl, payload, signature_hmac: sig, http_status: 200, attempts: 1, status: 'DELIVERED', created_at: now },
    });
  }

  const retryMatch = path.match(/^\/api\/v1\/documents\/([^/]+)\/retry$/);
  if (retryMatch && method === 'POST') {
    if (!canEdit) return json({ detail: 'Forbidden.' }, 403);
    const docId = decodeURIComponent(retryMatch[1]);
    const detail = await getDocDetail(db, orgId, docId);
    if (!detail) return json({ detail: 'Document not found.' }, 404);
    const result = extractLocal(detail.pages);
    const rec = reconcile(result.extracted);
    const now = nowIso();
    const confVals = Object.values(result.extracted.field_confidences || {});
    const confAvg = confVals.length ? Math.round((confVals.reduce((s, v) => s + v, 0) / confVals.length) * 10000) / 10000 : 0;
    await db.prepare('UPDATE extractions SET model_name = ?, extracted_json = ?, reconciliation_json = ?, confidence_avg = ?, latency_ms = ?, token_usage_json = ?, updated_at = ? WHERE document_id = ? AND org_id = ?')
      .bind(result.model_name, JSON.stringify(result.extracted), JSON.stringify(rec), confAvg, result.latency_ms, JSON.stringify(result.token_usage), now, docId, orgId).run();
    await replaceChunks(db, orgId, docId, detail.pages);
    return json(await getDocDetail(db, orgId, docId));
  }

  if (path === '/api/v1/eval-feedback' && method === 'GET') {
    const res = await db.prepare('SELECT * FROM eval_feedback WHERE org_id = ? ORDER BY created_at DESC LIMIT 100').bind(orgId).all();
    return json(res.results || []);
  }

  if (path === '/api/v1/eval/summary' && method === 'GET') {
    const extRes = await db.prepare('SELECT extracted_json, reconciliation_json, latency_ms, token_usage_json, human_corrected FROM extractions WHERE org_id = ?').bind(orgId).all();
    const rows = extRes.results || [];
    const total = rows.length;
    let passed = 0, corrected = 0, tokens = 0;
    const lats = [], byType = {};
    for (const r of rows) {
      const ext = JSON.parse(r.extracted_json);
      const rec = JSON.parse(r.reconciliation_json);
      const tok = JSON.parse(r.token_usage_json);
      const dt = ext.document_type || 'INVOICE';
      byType[dt] = (byType[dt] || 0) + 1;
      if (rec.overall_status === 'PASS') passed++;
      if (r.human_corrected) corrected++;
      lats.push(Number(r.latency_ms || 0));
      tokens += Number(tok.total_tokens || 0);
    }
    lats.sort((a, b) => a - b);
    const chunksRow = await db.prepare('SELECT COUNT(*) as c FROM document_chunks WHERE org_id = ?').bind(orgId).first();
    const fbRow = await db.prepare('SELECT COUNT(*) as c FROM eval_feedback WHERE org_id = ?').bind(orgId).first();
    const whRow = await db.prepare("SELECT COUNT(*) as c FROM webhook_deliveries WHERE org_id = ? AND status = 'DELIVERED'").bind(orgId).first();
    return json({
      org_id: orgId, total_documents: total,
      pass_rate: total ? Math.round((passed / total) * 10000) / 10000 : 0,
      correction_rate: total ? Math.round((corrected / total) * 10000) / 10000 : 0,
      avg_latency_ms: total ? Math.round(lats.reduce((s, v) => s + v, 0) / total) : 0,
      p95_latency_ms: total ? lats[Math.min(total - 1, Math.floor(total * 0.95))] : 0,
      total_tokens: tokens, total_chunks: Number(chunksRow?.c || 0),
      feedback_count: Number(fbRow?.c || 0), webhook_delivered_count: Number(whRow?.c || 0),
      by_type: byType,
    });
  }

  if (path === '/api/v1/webhooks/deliveries' && method === 'GET') {
    if (role === 'VIEWER') return json({ detail: 'VIEWER cannot inspect webhook payloads.' }, 403);
    const res = await db.prepare('SELECT * FROM webhook_deliveries WHERE org_id = ? ORDER BY created_at DESC LIMIT 100').bind(orgId).all();
    return json((res.results || []).map((r) => ({ ...r, payload: JSON.parse(r.payload_json) })));
  }

  const replayMatch = path.match(/^\/api\/v1\/webhooks\/deliveries\/([^/]+)\/replay$/);
  if (replayMatch && method === 'POST') {
    if (!canEdit) return json({ detail: 'Forbidden.' }, 403);
    const id = decodeURIComponent(replayMatch[1]);
    const row = await db.prepare('SELECT * FROM webhook_deliveries WHERE id = ? AND org_id = ?').bind(id, orgId).first();
    if (!row) return json({ detail: 'Webhook delivery not found.' }, 404);
    const payload = JSON.parse(row.payload_json);
    const attempts = Number(row.attempts) + 1;
    const sig = await signWebhook(payload, env.WEBHOOK_SIGNING_SECRET);
    await db.prepare("UPDATE webhook_deliveries SET attempts = ?, signature_hmac = ?, http_status = 200, status = 'DELIVERED' WHERE id = ? AND org_id = ?").bind(attempts, sig, id, orgId).run();
    return json({ ...row, payload, attempts, signature_hmac: sig, http_status: 200, status: 'DELIVERED' });
  }

  if (path === '/api/v1/rag/query' && method === 'POST') {
    const started = Date.now();
    const body = await request.json();
    const query = String(body.query || '').trim();
    const topK = Math.max(1, Math.min(10, Number(body.top_k || 5)));
    const docFilter = body.document_id ? String(body.document_id) : null;
    if (query.length < 2) return json({ detail: 'Query too short.' }, 400);

    const stmt = docFilter
      ? db.prepare('SELECT c.id, c.document_id, c.page_number, c.content, c.vector_json, d.filename FROM document_chunks c JOIN documents d ON d.id = c.document_id WHERE c.org_id = ? AND c.document_id = ?').bind(orgId, docFilter)
      : db.prepare('SELECT c.id, c.document_id, c.page_number, c.content, c.vector_json, d.filename FROM document_chunks c JOIN documents d ON d.id = c.document_id WHERE c.org_id = ?').bind(orgId);
    const rows = (await stmt.all()).results || [];

    const qToks = new Set(tokenize(query));
    const qVec = embedText(query);
    const docsToks = rows.map((r) => tokenize(r.content));
    const n = rows.length || 1;
    const avgdl = docsToks.reduce((s, t) => s + t.length, 0) / n || 1;
    const df = new Map();
    for (const toks of docsToks) {
      for (const t of new Set(toks)) df.set(t, (df.get(t) || 0) + 1);
    }

    const scored = rows.map((r, i) => {
      const toks = docsToks[i];
      const tf = new Map();
      for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
      let bm25 = 0;
      for (const qt of qToks) {
        const f = tf.get(qt) || 0;
        if (f > 0) {
          const idf = Math.log((n - (df.get(qt) || 0) + 0.5) / ((df.get(qt) || 0) + 0.5) + 1);
          bm25 += idf * (f * 2.5) / (f + 1.5 * (0.25 + 0.75 * ((toks.length || 1) / avgdl)));
        }
      }
      const vecScore = Math.max(0, cosine(qVec, JSON.parse(r.vector_json)));
      return { r, bm25, vecScore };
    });

    const kwRank = new Map();
    [...scored.keys()].sort((a, b) => scored[b].bm25 - scored[a].bm25).forEach((idx, rank) => { if (scored[idx].bm25 > 0) kwRank.set(idx, rank + 1); });
    const vecRank = new Map();
    [...scored.keys()].sort((a, b) => scored[b].vecScore - scored[a].vecScore).forEach((idx, rank) => { if (scored[idx].vecScore > 0) vecRank.set(idx, rank + 1); });

    const citations = scored
      .map((s, idx) => {
        const rrf = (kwRank.has(idx) ? 1 / (RRF_K + kwRank.get(idx)) : 0) + (vecRank.has(idx) ? 1 / (RRF_K + vecRank.get(idx)) : 0);
        if (rrf === 0) return null;
        return {
          chunk_id: s.r.id, document_id: s.r.document_id, filename: s.r.filename, page_number: s.r.page_number,
          snippet: s.r.content, rrf_score: Math.round(rrf * 100000) / 100000,
          bm25_score: Math.round(s.bm25 * 1000) / 1000, vector_score: Math.round(s.vecScore * 1000) / 1000,
        };
      })
      .filter(Boolean)
      .sort((a, b) => b.rrf_score - a.rrf_score || b.bm25_score - a.bm25_score)
      .slice(0, topK);

    const bestBm25 = Math.max(0, ...citations.map((c) => c.bm25_score));
    const bestVec = Math.max(0, ...citations.map((c) => c.vector_score));
    const grounded = citations.length > 0 && (bestBm25 >= 0.4 || bestVec >= 0.35);

    if (!grounded) {
      return json({
        org_id: orgId, query, grounded: false, citations: [],
        answer: "Insufficient evidence in this workspace's documents to answer reliably. Refused to speculate to avoid hallucinations.",
        latency_ms: Math.max(5, Date.now() - started), model_name: 'edge-abstention-gate',
      });
    }

    const relevant = citations.filter((c) => c.bm25_score >= 0.2 || c.vector_score >= 0.25).slice(0, 3);
    const chosen = relevant.length ? relevant : citations.slice(0, 2);
    const lines = ['Based on the retrieved excerpts in this organization:'];
    for (const c of chosen) {
      lines.push(`• ${c.snippet.length > 260 ? c.snippet.slice(0, 260) + '…' : c.snippet} [${c.filename} · P${c.page_number}]`);
    }
    return json({
      org_id: orgId, query, grounded: true, citations: chosen,
      answer: lines.join('\n'), latency_ms: Math.max(8, Date.now() - started), model_name: 'edge-hybrid-rrf-v1',
    });
  }

  return json({ detail: 'API endpoint not found.' }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      try {
        return await handleApi(request, env, url);
      } catch (err) {
        console.log(JSON.stringify({ level: 'error', path: url.pathname, error: String(err?.message || err) }));
        return json({ detail: 'Internal edge worker error.' }, 500);
      }
    }
    return env.ASSETS.fetch(request);
  },
};
