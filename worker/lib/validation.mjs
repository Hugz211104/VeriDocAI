// Strict input validation and SSRF guard for VeriDoc AI.

const MAX_STRING_LEN = 300;
const MAX_LINE_ITEMS = 200;

function isPrivateOrReservedIPv4(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => {
    if (!/^\d+$/.test(p)) return NaN;
    const n = Number(p);
    return n >= 0 && n <= 255 ? n : NaN;
  });
  if (nums.some((n) => Number.isNaN(n))) return false;
  const [a, b] = nums;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 192 && b === 0 && (nums[2] === 0 || nums[2] === 2)) return true; // IETF / TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function isPrivateOrReservedIPv6(host) {
  const clean = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (!clean.includes(':')) return false;
  if (clean === '::' || clean === '::1') return true;
  if (clean.startsWith('fc') || clean.startsWith('fd')) return true; // ULA fc00::/7
  if (/^fe[89ab]/.test(clean)) return true; // link-local fe80::/10
  if (clean.startsWith('ff')) return true; // multicast
  if (clean.startsWith('::ffff:')) {
    const mapped = clean.slice(7);
    if (isPrivateOrReservedIPv4(mapped)) return true;
    // Hex-encoded IPv4-mapped IPv6 e.g. ::ffff:7f00:1 or ::ffff:a9fe:a9fe
    return true;
  }
  return false;
}

export function validateWebhookUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { ok: false, error: 'Webhook URL must be a non-empty HTTPS URL.' };
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: 'Invalid webhook URL format.' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Webhook URL must use HTTPS.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Webhook URL must not embed credentials.' };
  }

  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host) return { ok: false, error: 'Webhook URL missing hostname.' };

  // Block localhost, internal TLDs, and cloud metadata hostnames
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.lan') ||
    host.endsWith('.home') ||
    host === 'metadata.google.internal' ||
    host === 'metadata' ||
    !host.includes('.')
  ) {
    return { ok: false, error: 'Webhook URL must not target local or internal hostnames.' };
  }

  // Block numeric / octal / hex obfuscated IPv4 literals (e.g. 2130706433, 0x7f000001, 0177.0.0.1)
  if (/^(0x[0-9a-f]+|\d+)$/i.test(host)) {
    return { ok: false, error: 'Webhook URL must not use integer IP addresses.' };
  }
  if (/^[0-9.xabcdef]+$/i.test(host) && host.split('.').every((p) => /^(0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(p))) {
    // Either standard IPv4 or octal/hex IPv4
    if (host.split('.').some((p) => /^0[0-7]+$/.test(p) || /^0x/i.test(p))) {
      return { ok: false, error: 'Webhook URL must not use octal/hex IP notation.' };
    }
    if (isPrivateOrReservedIPv4(host)) {
      return { ok: false, error: 'Webhook URL must not target private or reserved IPv4 addresses.' };
    }
  }
  if (isPrivateOrReservedIPv6(host)) {
    return { ok: false, error: 'Webhook URL must not target private or reserved IPv6 addresses.' };
  }

  return { ok: true, url: parsed.toString() };
}

function asCleanString(val, field, maxLen = MAX_STRING_LEN) {
  if (val === undefined || val === null) return { ok: true, value: '' };
  if (typeof val !== 'string') return { ok: false, error: `${field} must be a string.` };
  const trimmed = val.trim();
  if (trimmed.length > maxLen) return { ok: false, error: `${field} exceeds ${maxLen} characters.` };
  return { ok: true, value: trimmed };
}

function asNonNegativeNumber(val, field) {
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    return { ok: false, error: `${field} must be a finite number.` };
  }
  if (val < 0 || val > 1e15) {
    return { ok: false, error: `${field} must be between 0 and 1e15.` };
  }
  return { ok: true, value: val };
}

export function validateExtractedPayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'extracted payload must be a JSON object.' };
  }

  const docType = raw.document_type ?? 'INVOICE';
  if (!['INVOICE', 'CONTRACT', 'REPORT', 'GENERAL'].includes(docType)) {
    return { ok: false, error: 'document_type must be INVOICE, CONTRACT, REPORT, or GENERAL.' };
  }

  const strChecks = [
    ['vendor_name', 200],
    ['vendor_tax_id', 40],
    ['invoice_number', 80],
    ['issue_date', 40],
    ['due_date', 40],
    ['currency', 10],
  ];
  const out = {
    document_type: docType,
    document_meta: raw.document_meta ?? null,
    field_confidences: {},
    evidence_pages: {},
  };

  for (const [k, maxLen] of strChecks) {
    const r = asCleanString(raw[k], k, maxLen);
    if (!r.ok) return r;
    out[k] = r.value;
  }
  if (!out.currency) out.currency = 'VND';
  if (!/^[A-Za-z]{3,6}$/.test(out.currency)) {
    return { ok: false, error: 'currency must be a 3–6 letter ISO code (e.g. VND, USD).' };
  }
  out.currency = out.currency.toUpperCase();

  for (const k of ['subtotal', 'tax_rate', 'tax_amount', 'total_amount']) {
    const r = asNonNegativeNumber(raw[k] ?? 0, k);
    if (!r.ok) return r;
    out[k] = r.value;
  }
  if (out.tax_rate > 100) {
    return { ok: false, error: 'tax_rate cannot exceed 100%.' };
  }

  if (raw.line_items !== undefined && !Array.isArray(raw.line_items)) {
    return { ok: false, error: 'line_items must be an array.' };
  }
  const items = raw.line_items ?? [];
  if (items.length > MAX_LINE_ITEMS) {
    return { ok: false, error: `line_items cannot exceed ${MAX_LINE_ITEMS} rows.` };
  }
  out.line_items = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!it || typeof it !== 'object') {
      return { ok: false, error: `line_items[${i}] must be an object.` };
    }
    const desc = asCleanString(it.description, `line_items[${i}].description`, 300);
    if (!desc.ok) return desc;
    const qty = asNonNegativeNumber(it.quantity, `line_items[${i}].quantity`);
    if (!qty.ok) return qty;
    const unit = asNonNegativeNumber(it.unit_price, `line_items[${i}].unit_price`);
    if (!unit.ok) return unit;
    const total = asNonNegativeNumber(it.line_total, `line_items[${i}].line_total`);
    if (!total.ok) return total;
    const page = Number.isInteger(it.page_number) && it.page_number >= 1 ? it.page_number : 1;
    out.line_items.push({
      description: desc.value,
      quantity: qty.value,
      unit_price: unit.value,
      line_total: total.value,
      page_number: page,
    });
  }

  if (raw.field_confidences && typeof raw.field_confidences === 'object') {
    for (const [k, v] of Object.entries(raw.field_confidences)) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1) {
        out.field_confidences[k] = v;
      }
    }
  }
  if (raw.evidence_pages && typeof raw.evidence_pages === 'object') {
    for (const [k, v] of Object.entries(raw.evidence_pages)) {
      if (Number.isInteger(v) && v >= 1) {
        out.evidence_pages[k] = v;
      }
    }
  }

  return { ok: true, value: out };
}
