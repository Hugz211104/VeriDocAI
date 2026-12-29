// Evaluates extraction & deterministic reconciliation accuracy across the 100-invoice anonymized dataset.
// Enforces commercial release thresholds defined in eval/thresholds.json.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractDeterministic } from '../worker/lib/ai.mjs';
import { reconcile } from '../worker/lib/reconcile.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataset = JSON.parse(fs.readFileSync(path.join(__dirname, 'dataset_100_anonymized.json'), 'utf8'));
const thresholds = JSON.parse(fs.readFileSync(path.join(__dirname, 'thresholds.json'), 'utf8'));

const fields = Object.keys(thresholds.field_accuracy_thresholds);
const hits = Object.fromEntries(fields.map((f) => [f, 0]));
let expectedErrors = 0;
let caughtErrors = 0;
let cleanDocs = 0;
let falsePositives = 0;
const failures = [];

for (const sample of dataset) {
  const res = extractDeterministic(sample.pages);
  const ext = res.extracted;
  const rec = reconcile(ext);

  for (const f of fields) {
    const gt = sample.ground_truth[f];
    const got = ext[f];
    const ok =
      typeof gt === 'number'
        ? Math.abs(Number(got) - gt) <= 1.0
        : String(got || '').trim().toLowerCase() === String(gt || '').trim().toLowerCase();
    if (ok) {
      hits[f]++;
    } else {
      failures.push({ id: sample.id, field: f, expected: gt, actual: got });
    }
  }

  const flaggedError = rec.overall_status === 'ERROR';
  if (sample.expect_reconciliation_error) {
    expectedErrors++;
    if (flaggedError) caughtErrors++;
    else failures.push({ id: sample.id, field: 'reconciliation_error', expected: 'ERROR', actual: rec.overall_status });
  } else {
    cleanDocs++;
    if (flaggedError) {
      falsePositives++;
      failures.push({ id: sample.id, field: 'false_positive_error', expected: 'PASS', actual: rec.overall_status });
    }
  }
}

const n = dataset.length;
const fieldAccuracy = Object.fromEntries(fields.map((f) => [f, Number((hits[f] / n).toFixed(4))]));
const errorRecall = expectedErrors ? Number((caughtErrors / expectedErrors).toFixed(4)) : 1;
const fpr = cleanDocs ? Number((falsePositives / cleanDocs).toFixed(4)) : 0;

const gateChecks = [];
if (n < thresholds.dataset_min_samples) {
  gateChecks.push({ check: 'dataset_min_samples', pass: false, actual: n, required: thresholds.dataset_min_samples });
}
for (const [f, minAcc] of Object.entries(thresholds.field_accuracy_thresholds)) {
  gateChecks.push({
    check: `field:${f}`,
    pass: fieldAccuracy[f] >= minAcc,
    actual: fieldAccuracy[f],
    required: minAcc,
  });
}
gateChecks.push({
  check: 'reconciliation_error_recall',
  pass: errorRecall >= thresholds.reconciliation_error_recall_min,
  actual: errorRecall,
  required: thresholds.reconciliation_error_recall_min,
});
gateChecks.push({
  check: 'reconciliation_false_positive_rate',
  pass: fpr <= thresholds.reconciliation_false_positive_rate_max,
  actual: fpr,
  required: thresholds.reconciliation_false_positive_rate_max,
});

const allPassed = gateChecks.every((g) => g.pass);
const report = {
  evaluated_at: new Date().toISOString(),
  samples: n,
  field_accuracy: fieldAccuracy,
  reconciliation_error_recall: errorRecall,
  reconciliation_false_positive_rate: fpr,
  gate_passed: allPassed,
  gate_checks: gateChecks,
  sample_failures: failures.slice(0, 20),
};

fs.writeFileSync(path.join(__dirname, 'report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
console.log(JSON.stringify(report, null, 2));

if (!allPassed) {
  console.error('Commercial quality gate FAILED.');
  process.exit(1);
}
console.log('Commercial quality gate PASSED across all 100 anonymized invoices.');
