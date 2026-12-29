// Deterministic reconciliation & tenant-scoped duplicate detection
// Checks BOTH file SHA-256 hash AND normalized (vendor_tax_id, invoice_number).

export const MATH_TOLERANCE = 1.0;
export const LOW_CONF_THRESHOLD = 0.8;

export function fmtMoney(v, cur = 'VND') {
  return cur.toUpperCase() === 'VND'
    ? `${Math.round(v).toLocaleString('en-US')} VND`
    : `${Number(v).toFixed(2)} ${cur}`;
}

export function normalizeKey(val) {
  return String(val || '')
    .trim()
    .toUpperCase()
    .replace(/[\s\-_/.]+/g, '');
}

export async function findDuplicateDocument(db, orgId, { excludeDocId = null, sha256Hash = null, vendorTaxId = '', invoiceNumber = '' }) {
  // 1. Check exact file hash duplicate within tenant
  if (sha256Hash) {
    const stmt = excludeDocId
      ? db
          .prepare('SELECT id, filename FROM documents WHERE org_id = ? AND sha256_hash = ? AND id != ? LIMIT 1')
          .bind(orgId, sha256Hash, excludeDocId)
      : db
          .prepare('SELECT id, filename FROM documents WHERE org_id = ? AND sha256_hash = ? LIMIT 1')
          .bind(orgId, sha256Hash);
    const dupHash = await stmt.first();
    if (dupHash) {
      return {
        duplicateId: dupHash.id,
        duplicateReason: `Duplicate file SHA-256 matches ${dupHash.filename} (${dupHash.id}).`,
      };
    }
  }

  // 2. Check business-key duplicate: (vendor_tax_id, invoice_number) within tenant
  const normTax = normalizeKey(vendorTaxId);
  const normInv = normalizeKey(invoiceNumber);
  if (normTax && normInv) {
    const stmt = excludeDocId
      ? db
          .prepare(
            `SELECT e.document_id AS id, d.filename
             FROM extractions e
             JOIN documents d ON d.id = e.document_id
             WHERE e.org_id = ? AND e.vendor_tax_id_norm = ? AND e.invoice_number_norm = ? AND e.document_id != ?
             LIMIT 1`,
          )
          .bind(orgId, normTax, normInv, excludeDocId)
      : db
          .prepare(
            `SELECT e.document_id AS id, d.filename
             FROM extractions e
             JOIN documents d ON d.id = e.document_id
             WHERE e.org_id = ? AND e.vendor_tax_id_norm = ? AND e.invoice_number_norm = ?
             LIMIT 1`,
          )
          .bind(orgId, normTax, normInv);
    const dupInv = await stmt.first();
    if (dupInv) {
      return {
        duplicateId: dupInv.id,
        duplicateReason: `Duplicate invoice (Tax ID ${vendorTaxId} + Invoice #${invoiceNumber}) matches ${dupInv.filename} (${dupInv.id}).`,
      };
    }
  }

  return { duplicateId: null, duplicateReason: null };
}

export function reconcile(inv, dupId = null, dupReason = null) {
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
    label: 'Tenant-scoped duplicate detection (SHA-256 + Tax ID/Invoice #)',
    status: dupId ? 'ERROR' : 'PASS',
    expected: 'Unique SHA-256 & (Tax ID, Invoice #)',
    actual: dupId ? `Duplicate of ${dupId}` : 'Unique in workspace',
    detail: dupReason || (dupId ? `Matches ${dupId}.` : 'No duplicate hash or (Tax ID, Invoice #) in this tenant.'),
  });

  // Only flag fields with real unverified / low source-grounding scores (no fabricated constants)
  const confEntries = Object.entries(inv.field_confidences || {});
  if (confEntries.length > 0) {
    const lowConf = confEntries
      .filter(([, v]) => typeof v === 'number' && v < LOW_CONF_THRESHOLD)
      .map(([k, v]) => `${k} (${Math.round(v * 100)}%)`);
    checks.push({
      code: 'SOURCE_GROUNDING',
      label: 'Source-grounding verification',
      status: lowConf.length ? 'WARNING' : 'PASS',
      expected: 'All extracted values grounded in source text',
      actual: lowConf.length ? lowConf.join(', ') : 'All values verified in source text',
      detail: lowConf.length
        ? 'Unverified fields were not found verbatim in source text — inspect manually.'
        : 'Every extracted field matched verbatim in the source document.',
    });
  }

  const sts = new Set(checks.map((c) => c.status));
  return {
    overall_status: sts.has('ERROR') ? 'ERROR' : sts.has('WARNING') ? 'WARNING' : 'PASS',
    checks,
    math_diff: totDiff,
    is_duplicate: Boolean(dupId),
    duplicate_of_document_id: dupId,
  };
}
