// Generates 100 diverse, 100% synthetic & anonymized invoices for field-level extraction benchmarking.
// Covers Vietnamese VAT (0%, 8%, 10%), USD/EUR commercial invoices, multi-page invoices,
// '.' vs ',' number separators, and intentional arithmetic/VAT mismatch traps.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const VENDORS_VN = [
  ['Công ty TNHH Bao Bì Mẫu Số 01', '0310000101'],
  ['Công ty CP Vận Tải Lạnh Anonymized', '0310000202'],
  ['Công ty TNHH Nhựa Công Nghiệp Demo', '0310000303'],
  ['Công ty CP Hóa Chất Tổng Hợp Sample', '0310000404'],
  ['Doanh Nghiệp Tư Nhân Kho Vận Thử Nghiệm', '0310000505'],
  ['Công ty TNHH Thiết Bị Tự Động Hóa Test', '0310000606'],
];

const VENDORS_EN = [
  ['Acme Packaging Synthetic Ltd.', 'US99000111'],
  ['Northstar Cold Chain Demo Corp.', 'EU88000222'],
  ['Pacific Polymer Supply Sample Inc.', 'SG77000333'],
  ['EuroLogistics Anonymized GmbH', 'DE66000444'],
];

const ITEMS_VN = [
  ['Ly nhựa PP 500ml (Thùng)', 380000],
  ['Ống hút sinh học bọc màng (Thùng)', 240000],
  ['Hạt nhựa PP nguyên sinh (Bao 25kg)', 850000],
  ['Màng co nhiệt POF 15 micron (Cuộn)', 420000],
  ['Cước vận chuyển lạnh tuyến HCM-BD', 1500000],
  ['Phí lưu kho bảo quản mát (Ngày)', 250000],
];

const ITEMS_EN = [
  ['Corrugated shipping cartons (Pallet)', 450],
  ['Refrigerated haulage service', 1200],
  ['Food-grade resin granules (Ton)', 980],
  ['Cold storage handling surcharge', 180],
];

function fmtSep(n, dotThousands) {
  const s = String(Math.round(n));
  const sep = dotThousands ? '.' : ',';
  return s.replace(/\B(?=(\d{3})+(?!\d))/g, sep);
}

const dataset = [];

for (let i = 1; i <= 100; i++) {
  const isVn = i <= 65;
  const isMismatchTrap = i % 10 === 0; // 10 intentional arithmetic/OCR mismatch invoices
  const isMultiPage = i % 5 === 0;
  const useDotThousands = isVn && i % 2 === 0;
  const currency = isVn ? 'VND' : i % 3 === 0 ? 'EUR' : 'USD';
  const taxRate = i % 7 === 0 ? 0 : isVn ? (i % 2 === 0 ? 8 : 10) : 10;

  const [vendorName, vendorTaxId] = isVn
    ? VENDORS_VN[i % VENDORS_VN.length]
    : VENDORS_EN[i % VENDORS_EN.length];

  const invNo = isVn
    ? `HD-2026-${String(i).padStart(4, '0')}`
    : `INV-2026-${String(i).padStart(4, '0')}`;
  const month = String(((i - 1) % 12) + 1).padStart(2, '0');
  const day = String(((i - 1) % 28) + 1).padStart(2, '0');
  const issueDate = `2026-${month}-${day}`;

  const pool = isVn ? ITEMS_VN : ITEMS_EN;
  const lineCount = (i % 3) + 1;
  const lineItems = [];
  for (let j = 0; j < lineCount; j++) {
    const [desc, price] = pool[(i + j) % pool.length];
    const qty = ((i + j) % 8) + 1;
    lineItems.push({
      description: desc,
      quantity: qty,
      unit_price: price,
      line_total: qty * price,
      page_number: 1,
    });
  }

  const subtotal = lineItems.reduce((s, it) => s + it.line_total, 0);
  const taxAmount = Math.round((subtotal * taxRate) / 100);
  const trueTotal = subtotal + taxAmount;
  const printedTotal = isMismatchTrap ? trueTotal + (isVn ? 100000 : 50) : trueTotal;

  const itemLines = lineItems
    .map(
      (it) =>
        `- ${it.description} | ${it.quantity} | ${fmtSep(it.unit_price, useDotThousands)} | ${fmtSep(it.line_total, useDotThousands)}`,
    )
    .join('\n');

  let pages;
  if (isVn) {
    const p1 = [
      'HÓA ĐƠN GIÁ TRỊ GIA TĂNG (MẪU ẨN DANH)',
      `Nhà cung cấp: ${vendorName}`,
      `Mã số thuế: ${vendorTaxId}`,
      `Số hóa đơn: ${invNo}`,
      `Ngày lập: ${issueDate}`,
      'Mô tả | SL | Đơn giá | Thành tiền',
      itemLines,
    ].join('\n');
    const summaryBlock = [
      'TỔNG HỢP THANH TOÁN',
      `Tạm tính: ${fmtSep(subtotal, useDotThousands)} VND`,
      `Thuế suất: ${taxRate}%`,
      `Tiền thuế GTGT: ${fmtSep(taxAmount, useDotThousands)} VND`,
      `Tổng cộng: ${fmtSep(printedTotal, useDotThousands)} VND`,
    ].join('\n');
    pages = isMultiPage
      ? [
          { page_number: 1, text: p1 },
          { page_number: 2, text: summaryBlock },
        ]
      : [{ page_number: 1, text: `${p1}\n${summaryBlock}` }];
  } else {
    const p1 = [
      'COMMERCIAL INVOICE (ANONYMIZED BENCHMARK)',
      `Vendor: ${vendorName}`,
      `Tax ID: ${vendorTaxId}`,
      `Invoice No: ${invNo}`,
      `Issue Date: ${issueDate}`,
      'Description | Qty | Unit Price | Line Total',
      itemLines,
    ].join('\n');
    const summaryBlock = [
      `Subtotal: ${fmtSep(subtotal, false)} ${currency}`,
      `VAT (${taxRate}%): ${fmtSep(taxAmount, false)} ${currency}`,
      `Grand Total: ${fmtSep(printedTotal, false)} ${currency}`,
    ].join('\n');
    pages = isMultiPage
      ? [
          { page_number: 1, text: p1 },
          { page_number: 2, text: summaryBlock },
        ]
      : [{ page_number: 1, text: `${p1}\n${summaryBlock}` }];
  }

  dataset.push({
    id: `bench-${String(i).padStart(3, '0')}`,
    locale: isVn ? 'vi' : 'en',
    currency,
    multi_page: isMultiPage,
    expect_reconciliation_error: isMismatchTrap,
    pages,
    ground_truth: {
      vendor_name: vendorName,
      vendor_tax_id: vendorTaxId,
      invoice_number: invNo,
      issue_date: issueDate,
      subtotal,
      tax_amount: taxAmount,
      total_amount: printedTotal,
    },
  });
}

const outPath = path.join(__dirname, 'dataset_100_anonymized.json');
fs.writeFileSync(outPath, JSON.stringify(dataset, null, 2) + '\n', 'utf8');
console.log(`Generated ${dataset.length} anonymized benchmark invoices at ${outPath}`);
