import assert from "node:assert/strict";
import test from "node:test";
import { filterCustomerDirectoryRows } from "../src/components/CustomerDirectory.js";

test("page filtering is accent-insensitive and only searches disclosed directory fields", () => {
  const rows = [
    { id: "991", name: "Žďárská syntetická firma", email: "test@example.test", billingEmail: "fakturace@example.test", address: { city: "Žďár nad Sázavou" }, hiddenNote: "PRIVATE_NOTE" },
    { id: "992", name: "Jiný subjekt", email: null, address: {} }
  ];
  const before = structuredClone(rows);
  assert.deepEqual(filterCustomerDirectoryRows(rows, "zdarska zdar", "companies"), [rows[0]]);
  assert.deepEqual(filterCustomerDirectoryRows(rows, "fakturace", "companies"), [rows[0]]);
  assert.deepEqual(filterCustomerDirectoryRows(rows, "PRIVATE_NOTE", "companies"), []);
  assert.deepEqual(filterCustomerDirectoryRows(rows, "991", "companies"), []);
  assert.deepEqual(rows, before);
});

test("an unresolved parent caption is never searchable as a verified subject", () => {
  const rows = [
    { displayName: "Syntetický kontakt", company: { id: null, name: "Nedoložená firma", state: "conflict" } },
    { displayName: "Druhý kontakt", company: { id: "71", name: "Zdrojový subjekt", state: "source_reference" } }
  ];
  assert.deepEqual(filterCustomerDirectoryRows(rows, "Nedoložená", "contacts"), []);
  assert.deepEqual(filterCustomerDirectoryRows(rows, "zdrojovy subjekt", "contacts"), [rows[1]]);
  assert.deepEqual(filterCustomerDirectoryRows(rows, "", "contacts"), rows);
});
