import assert from "node:assert/strict";
import test from "node:test";
import {
  forwardLedgerPage,
  LEDGER_PAGE_SIZE,
  newestLedgerPage,
  newestLedgerPageFor,
} from "../app/ledger-pagination.ts";

test("forward pages are bounded, 1-based, and clamp without cloning a larger window", () => {
  const values = Array.from({ length: 120 }, (_, index) => index + 1);
  const first = forwardLedgerPage(values, 0);
  assert.deepEqual(first, { items: values.slice(0, 50), page: 0, pages: 3, total: 120, start: 1, end: 50 });
  assert.equal(first.items.length, LEDGER_PAGE_SIZE);
  const last = forwardLedgerPage(values, 99);
  assert.deepEqual(last.items, values.slice(100));
  assert.equal(last.page, 2);
  assert.equal(last.start, 101);
  assert.equal(last.end, 120);
  assert.equal(forwardLedgerPage([], 3).pages, 1);
  assert.throws(() => forwardLedgerPage(values, 0, 0), /tamaño de página/u);
});

test("newest-first history scans once, keeps explicit load-more bounds, and locates drill-down targets", () => {
  const values = Array.from({ length: 130 }, (_, index) => ({ id: index, keep: index % 2 === 0 }));
  const page = newestLedgerPage(values, (value) => value.keep, 1, 10);
  assert.equal(page.total, 65);
  assert.equal(page.pages, 7);
  assert.deepEqual(page.items.map((value) => value.id), [108, 106, 104, 102, 100, 98, 96, 94, 92, 90]);
  assert.equal(newestLedgerPageFor(values, (value) => value.keep, (value) => value.id === 90, 10), 1);
  assert.equal(newestLedgerPageFor(values, (value) => value.keep, (value) => value.id === 1), null);
  const clamped = newestLedgerPage(values, (value) => value.keep, 99, 10);
  assert.equal(clamped.page, 6);
  assert.equal(clamped.items.length, 5);
});
