import assert from "node:assert/strict";
import { test } from "node:test";
import { compareKaiserSourceRows } from "../functions/_lib/collection-routes-store.js";

const field = columnName => ({ confirmed: true, columns: [{ entityName: "ContractRow", columnName }] });
const metadata = { consistencyFields: { fields: {
  addressPlace: field("PickupAddressRuian"), pickupDays: field("CollectionDay_FK")
} } };
const page = (Id, extra = {}) => ({ Id, Contract_FK_RecordId: "contract", ...extra });
const row = (contractRowId, extra = {}) => ({ contractId: "contract", contractRowId,
  sourceEntity: "ContractRow", svozKaiserIncluded: true, serviceMode: "regular", ...extra });
const preview = (rows, extra = {}) => ({ rows, metadata, ...extra });
const blank = () => ({ presentBoth: 0, pageOnly: 0, previewOnly: 0, absentBoth: 0, unavailable: 0 });
const freeze = value => {
  if (value && typeof value === "object") {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
};

test("distinguishes all four observable field-presence outcomes", () => {
  const result = compareKaiserSourceRows([
    page("1", { PickupAddressRuian: "source-a" }), page("2", { PickupAddressRuian: "source-b" }),
    page("3"), page("4")
  ], preview([row("1", { addressPlaceRaw: "mapped-a" }), row("2"),
    row("3", { addressPlaceRaw: "enriched-c" }), row("4")]));
  assert.equal(result.matched, 4);
  assert.deepEqual(result.address, { presentBoth: 1, pageOnly: 1, previewOnly: 1, absentBoth: 1, unavailable: 0 });
});
for (const [name, spec] of Object.entries({
  unconfirmed: { confirmed: false, columns: [{ entityName: "ContractRow", columnName: "PickupAddressRuian" }] },
  invalidConfirmation: { confirmed: "true", columns: [{ entityName: "ContractRow", columnName: "PickupAddressRuian" }] },
  wrongEntity: { confirmed: true, columns: [{ entityName: "Contract", columnName: "PickupAddressRuian" }] },
  missingColumns: { confirmed: true },
  malformedColumns: { confirmed: true, columns: {} },
  unreadableColumns: { confirmed: true, columns: [null, {}, { entityName: "ContractRow", columnName: 42 }] }
})) {
  test("unavailable metadata never becomes an absent source value: " + name, () => {
    const result = compareKaiserSourceRows([page("1")], preview([row("1")], {
      metadata: { consistencyFields: { fields: { addressPlace: spec } } }
    }));
    assert.equal(result.address.unavailable, 1);
    assert.equal(result.address.absentBoth, 0);
  });
}
test("a failed schema read remains unavailable even when the preview has a fallback", () => {
  const result = compareKaiserSourceRows([page("1", { PickupAddressRuian: "raw" })],
    preview([row("1", { addressPlaceRaw: "fallback", pickupDaysText: "Mon" })], {
      metadata: { consistencyFields: { ...metadata.consistencyFields, readFailed: true } }
    }));
  assert.equal(result.address.unavailable, 1);
  assert.equal(result.days.unavailable, 1);
  assert.equal(result.address.previewOnly, 0);
});
test("reads existing FK caption projections and recognizes enriched frequency", () => {
  const result = compareKaiserSourceRows([page("1", { CollectionDay_FK_Caption: "Mon" })],
    preview([row("1", { pickupDaysText: "pondělí", frequency: "weekly" })]));
  assert.equal(result.days.presentBoth, 1);
  assert.equal(result.interval.previewOnly, 1);
  assert.equal(result.interval.pageOnly, 0);
});
test("on-demand rows do not acquire false missing-day or frequency findings", () => {
  const result = compareKaiserSourceRows([page("1")], preview([row("1", { serviceMode: "on_demand" })]));
  assert.equal(result.nonRegular, 1);
  assert.deepEqual(result.days, blank());
  assert.deepEqual(result.interval, blank());
  assert.equal(result.address.absentBoth, 1);
});
for (const count of [2, 3]) {
  test("duplicate source keys never choose a first or last row: " + count, () => {
    const result = compareKaiserSourceRows(Array.from({ length: count }, () =>
      page("1", { PickupAddressRuian: "not-an-authoritative-match" })), preview([row("1")]));
    assert.equal(result.matched, 0);
    assert.equal(result.ambiguous, count);
    assert.deepEqual(result.address, blank());
  });
  test("duplicate preview keys never choose a first or last row: " + count, () => {
    const result = compareKaiserSourceRows([page("1")],
      preview(Array.from({ length: count }, () => row("1", { addressPlaceRaw: "not-a-match" }))));
    assert.equal(result.matched, 0);
    assert.equal(result.ambiguous, 1);
    assert.deepEqual(result.address, blank());
  });
}
test("a row ID alone cannot associate a different contract", () => {
  const result = compareKaiserSourceRows([page("same-id")],
    preview([row("same-id", { contractId: "different-contract" })]));
  assert.equal(result.matched, 0);
  assert.equal(result.missingInPreview, 1);
  assert.equal(result.missingOnPage, 1);
});
test("delimiter-like text in IDs cannot cause a composite-key collision", () => {
  const result = compareKaiserSourceRows([page("c", { Contract_FK_RecordId: "a|b" })],
    preview([row("b|c", { contractId: "a" })]));
  assert.equal(result.matched, 0);
});
test("safe scalar IDs can match their trimmed string representations", () => {
  const result = compareKaiserSourceRows([page(2, { Contract_FK_RecordId: 1 })],
    preview([row(" 2 ", { contractId: " 1 " })]));
  assert.equal(result.matched, 1);
});
for (const [name, source] of Object.entries({
  recordId: { RecordId: "row", Contract_FK_RecordId: "contract", Contract_FK: "display caption" },
  fkId: { Id: "row", Contract_FK_Id: "contract" },
  contractId: { Id: "row", ContractId: "contract", Contract_FK: { Caption: "unusable display" } }
})) {
  test("supports an explicit scalar source identity: " + name, () => {
    assert.equal(compareKaiserSourceRows([source], preview([row("row")])).matched, 1);
  });
}
for (const [name, invalid] of Object.entries({
  object: {}, array: [], boolean: true, unsafeNumber: Number.MAX_SAFE_INTEGER + 1
})) {
  test("invalid identity cannot become a plausible shared string key: " + name, () => {
    const result = compareKaiserSourceRows([page("row", { Contract_FK_RecordId: invalid })],
      preview([row("row", { contractId: String(invalid) })]));
    assert.equal(result.matched, 0);
    assert.equal(result.unkeyedPageRows, 1);
    assert.equal(result.ambiguous, 1);
  });
}
test("unkeyed preview rows are distinct from a missing valid source key", () => {
  const result = compareKaiserSourceRows([page("1")], preview([row(" ")]));
  assert.equal(result.unkeyedPreviewRows, 1);
  assert.equal(result.missingOnPage, 0);
  assert.equal(result.missingInPreview, 1);
});
test("null source rows and null preview entries cannot manufacture matches", () => {
  const result = compareKaiserSourceRows([null, page("1")], preview([null, row("1")]));
  assert.equal(result.unkeyedPageRows, 1);
  assert.equal(result.ambiguous, 1);
  assert.equal(result.matched, 1);
  assert.equal(result.previewRows, 1);
});
test("preserves the strict Svoz Kaiser and ContractRow scope", () => {
  const result = compareKaiserSourceRows([page("1")], preview([
    row("1", { svozKaiserIncluded: false }), row("1", { svozKaiserIncluded: 1 }),
    row("1", { sourceEntity: "Contract" })
  ]));
  assert.equal(result.previewRows, 0);
  assert.equal(result.missingInPreview, 1);
  assert.equal(result.matched, 0);
});
test("missing input is a concrete unavailable result rather than an empty success", () => {
  for (const [source, mapped] of [[null, preview([])], [[], null], [[], {}], [{}, preview([])]]) {
    assert.throws(() => compareKaiserSourceRows(source, mapped), error =>
      error.status === 503 && error.code === "collection_routes_source_comparison_unavailable");
  }
});
test("field presence explicitly does not certify value equality or route correctness", () => {
  const result = compareKaiserSourceRows([page("1", { PickupAddressRuian: "different-source-address" })],
    preview([row("1", { addressPlaceRaw: "different-preview-address" })]));
  assert.equal(result.address.presentBoth, 1);
  assert.equal(result.comparisonMode, "field_presence");
  assert.equal(result.valueEqualityVerified, false);
  assert.equal(result.sourceStage, "get_page_before_enrichment");
  assert.equal(result.previewStage, "enriched_preview");
});
test("keeps frozen inputs unchanged and never exports identifiers or customer values", () => {
  const source = freeze([page("PRIVATE-ROW-ID", { Contract_FK_RecordId: "PRIVATE-CONTRACT-ID",
    PickupAddressRuian: "PRIVATE-ADDRESS", CollectionDay_FK: "PRIVATE-DAY" })]);
  const mapped = freeze(preview([row("PRIVATE-ROW-ID", { contractId: "PRIVATE-CONTRACT-ID",
    addressPlaceRaw: "PRIVATE-ENRICHED-ADDRESS", pickupDaysText: "PRIVATE-PREVIEW-DAY",
    issues: [{ type: "possible-site-duplicate" }] })]));
  const before = JSON.stringify({ source, mapped });
  const result = compareKaiserSourceRows(source, mapped);
  assert.equal(result.matched, 1);
  assert.equal(result.possibleDuplicateRows, 1);
  assert.equal(JSON.stringify(result).includes("PRIVATE-"), false);
  assert.equal(JSON.stringify({ source, mapped }), before);
});
