import assert from "node:assert/strict";

import { __inferCollectionRouteContainerForTest } from "../functions/_lib/collection-route-optimization-preview.js";
import {
  compareKaiserSourceRows,
  __addressPlaceQualityIssuesForTest,
  __buildVistosKommunalPreviewForTest,
  __buildVistosSvozKaiserWatchdogForTest,
  __collectionRoutesSiteAddressTextForTest,
  __enrichVistosRowsByIdForTest,
  __inferVistosContainerForTest,
  __pickupDayConsistencyIssuesForTest,
  __pickupDayDisplayValueForTest,
  __pickupDayEntriesFromValuesForTest,
  __pickupDayScheduleFromValuesForTest,
  __preferredVistosAddressPlaceValueForTest,
  __textLooksLikeOnDemandCollectionServiceForTest,
  __vistosAddressPartsFromAddressPlaceForTest
} from "../functions/_lib/collection-routes-store.js";
import {
  __buildCollectionRouteSourceRowsForTest,
  __buildCollectionRouteRepairWorkbookForTest,
  __collectionRouteSourceVehicleFromFilenameForTest,
  __deriveCollectionRouteSourceFieldsForTest
} from "../functions/_lib/collection-route-sources-store.js";

function derive(originalText) {
  return __deriveCollectionRouteSourceFieldsForTest({ originalText });
}

{
  const row = derive("27 | HYDROCOM, spol. s r.o. | Brno, Havránkova 11 | SKO | 1100 l | 1x7");
  assert.equal(row.customerName, "HYDROCOM, spol. s r.o.");
  assert.equal(row.addressText, "Brno, Havránkova 11");
}

{
  const row = derive("1 | Dopravně ovchodní společnost DOS Brno, s.r.o. | Brno, Úlehlova 18   DOS | SKO | 1100 l | 1x7");
  assert.equal(row.customerName, "Dopravně ovchodní společnost DOS Brno, s.r.o.");
  assert.match(row.addressText, /^Brno, Úlehlova 18\s+DOS$/);
}

{
  const row = derive("611 | PEPCO Bystrc | náměstí 28.dubna 1069/2 | PAPÍR | 1100 l | 1x7");
  assert.equal(row.customerName, "PEPCO Bystrc");
  assert.equal(row.addressText, "náměstí 28.dubna 1069/2");
}

{
  const row = derive("611 | PEPCO Bystrc, náměstí 28.dubna 1069/2 | PAPÍR | 1100 l | 1x7");
  assert.equal(row.customerName, "PEPCO Bystrc");
  assert.equal(row.addressText, "náměstí 28.dubna 1069/2");
}

{
  const row = derive("762 | Brno, Úlehlova 18 DOS | SKO | 1100 l | 1x7");
  assert.equal(row.customerName, "");
  assert.equal(row.addressText, "Brno, Úlehlova 18 DOS");
  assert.equal(row.mappingStatus, "chybí adresa");
}

{
  const row = derive("1 | Bio-Cirkle s.r.o. | Brno, Trnkova 117 | sudá středa | 1x7 | P240 | 1 | DPI");
  assert.equal(row.customerName, "Bio-Cirkle s.r.o.");
  assert.equal(row.addressText, "Brno, Trnkova 117");
}

{
  const row = derive("SKO | LIDL, Šumavská 519/35, Brno , TEL.: ZÁVORA - 737993372 | 2x1100");
  assert.equal(row.customerName, "LIDL");
  assert.equal(row.addressText, "Šumavská 519/35, Brno");
}

{
  const row = derive("SKO | Café Plaček, Minoritská | 2x 240 ltr | 3x7");
  assert.equal(row.customerName, "Café Plaček");
  assert.equal(row.addressText, "Minoritská");
}

{
  const container = __inferCollectionRouteContainerForTest("37 | TIERRA VERDE s.r.o. | 1100 tr - SKO | 2", [
    "37",
    "TIERRA VERDE s.r.o.",
    "1100 tr - SKO",
    "2"
  ]);
  assert.equal(container.containerVolume, 1100);
  assert.equal(container.containerCount, 2);
}

{
  const container = __inferVistosContainerForTest({
    Name: "SKO - 240 ltr SKO 1 x 30 ANO",
    Quantity: "1"
  });
  assert.equal(container.volume, 240);
  assert.equal(container.nameVolume, 240);
  assert.equal(container.volumeSource, "name");
  assert.equal(container.volumeMismatch, false);
}

{
  const container = __inferVistosContainerForTest({
    Name: "SKO 1 x 30 ANO",
    Quantity: "1"
  });
  assert.equal(container.known, false);
  assert.equal(container.volume, 0);
}

{
  const pickup = __pickupDayEntriesFromValuesForTest([{
    value: "18333",
    rawValue: "18333",
    caption: "Svozový den",
    columnName: "CollectionDay_FK"
  }]);
  assert.equal(pickup.entries.length, 1);
  assert.equal(pickup.entries[0].day, "CT");
  assert.equal(pickup.entries[0].parity, "odd");
  assert.equal(pickup.unknownTexts.length, 0);
  assert.equal(__pickupDayDisplayValueForTest({ value: "18330" }), "pondělí lichá");
  assert.equal(__pickupDayDisplayValueForTest({ value: "18337" }), "pondělí sudá");
  assert.equal(__pickupDayDisplayValueForTest({ value: "18330,18337" }), "pondělí lichá, pondělí sudá");
}

{
  const values = [{
    value: "18337",
    rawValue: "18337",
    caption: "Svozový den",
    columnName: "CollectionDay_FK"
  }];
  const schedule = __pickupDayScheduleFromValuesForTest({ frequency: "1x7", values });
  const issues = __pickupDayConsistencyIssuesForTest({ frequency: "1x7", values, fieldConfirmed: true, schedule });
  assert.equal(schedule.displayText, "pondělí sudá, pondělí lichá (dopočteno)");
  assert.equal(schedule.inferredEntries.length, 1);
  assert.equal(issues.length, 0);
}

{
  const values = [{
    value: "18339",
    rawValue: "18339",
    caption: "Svozový den",
    columnName: "CollectionDay_FK"
  }];
  const schedule = __pickupDayScheduleFromValuesForTest({ frequency: "1x30", values });
  const issues = __pickupDayConsistencyIssuesForTest({ frequency: "1x30", values, fieldConfirmed: true, schedule });
  assert.equal(schedule.displayText, "středa sudá");
  assert.equal(schedule.inferredEntries.length, 0);
  assert.equal(issues.length, 0);
}

{
  const values = [{
    value: "18337",
    rawValue: "18337",
    caption: "Svozový den",
    columnName: "CollectionDay_FK"
  }];
  const schedule = __pickupDayScheduleFromValuesForTest({ frequency: "2x7", values });
  const issues = __pickupDayConsistencyIssuesForTest({ frequency: "2x7", values, fieldConfirmed: true, schedule });
  assert.equal(schedule.displayText, "pondělí sudá");
  assert.equal(schedule.inferredEntries.length, 0);
  assert.equal(issues.some((issue) => issue.type === "pickup-days-even-odd-mismatch"), true);
}

{
  const values = [
    {
      value: "18331",
      rawValue: "18331",
      caption: "Svozový den",
      columnName: "CollectionDay_FK"
    },
    {
      value: "18334",
      rawValue: "18334",
      caption: "Svozový den",
      columnName: "CollectionDay_FK"
    }
  ];
  const schedule = __pickupDayScheduleFromValuesForTest({ frequency: "2x7", values });
  const issues = __pickupDayConsistencyIssuesForTest({ frequency: "2x7", values, fieldConfirmed: true, schedule });
  assert.equal(schedule.displayText, "úterý lichá, pátek lichá, úterý sudá (dopočteno), pátek sudá (dopočteno)");
  assert.equal(schedule.inferredEntries.length, 2);
  assert.equal(issues.length, 0);
}

{
  const values = [
    {
      value: "18330",
      rawValue: "18330",
      caption: "Svozový den",
      columnName: "CollectionDay_FK"
    },
    {
      value: "18332",
      rawValue: "18332",
      caption: "Svozový den",
      columnName: "CollectionDay_FK"
    },
    {
      value: "18334",
      rawValue: "18334",
      caption: "Svozový den",
      columnName: "CollectionDay_FK"
    }
  ];
  const schedule = __pickupDayScheduleFromValuesForTest({ frequency: "3x7", values });
  const issues = __pickupDayConsistencyIssuesForTest({ frequency: "3x7", values, fieldConfirmed: true, schedule });
  assert.equal(
    schedule.displayText,
    "pondělí lichá, středa lichá, pátek lichá, pondělí sudá (dopočteno), středa sudá (dopočteno), pátek sudá (dopočteno)"
  );
  assert.equal(schedule.inferredEntries.length, 3);
  assert.equal(issues.length, 0);
}

{
  const values = [
    {
      value: "18330",
      rawValue: "18330",
      caption: "Svozový den",
      columnName: "CollectionDay_FK"
    },
    {
      value: "18332",
      rawValue: "18332",
      caption: "Svozový den",
      columnName: "CollectionDay_FK"
    }
  ];
  const schedule = __pickupDayScheduleFromValuesForTest({ frequency: "3x7", values });
  assert.equal(schedule.inferredEntries.length, 0);
}

{
  const values = [
    {
      value: "18330",
      rawValue: "18330",
      caption: "Svozový den",
      columnName: "CollectionDay_FK"
    },
    {
      value: "18339",
      rawValue: "18339",
      caption: "Svozový den",
      columnName: "CollectionDay_FK"
    },
    {
      value: "18334",
      rawValue: "18334",
      caption: "Svozový den",
      columnName: "CollectionDay_FK"
    }
  ];
  const schedule = __pickupDayScheduleFromValuesForTest({ frequency: "3x7", values });
  assert.equal(schedule.inferredEntries.length, 0);
}

{
  const values = [
    {
      value: "18337",
      rawValue: "18337",
      caption: "Svozový den",
      columnName: "CollectionDay_FK"
    },
    {
      value: "18331",
      rawValue: "18331",
      caption: "Svozový den",
      columnName: "CollectionDay_FK"
    }
  ];
  const schedule = __pickupDayScheduleFromValuesForTest({ frequency: "1x7", values });
  const issues = __pickupDayConsistencyIssuesForTest({ frequency: "1x7", values, fieldConfirmed: true, schedule });
  assert.equal(schedule.displayText, "pondělí sudá, úterý lichá");
  assert.equal(issues.some((issue) => issue.type === "pickup-days-even-odd-mismatch"), true);
}

{
  const addressPlace = __preferredVistosAddressPlaceValueForTest(
    [{
      value: "Company",
      rawValue: "Company",
      caption: "Adresní místo",
      columnName: "PickupAddressRuian"
    }],
    "U Vlečky 726/5c, 617 00 Brno - Komárov",
    "4 KLUCI OD KOL s.r.o. - 08576726"
  );
  assert.equal(addressPlace, "");
}

{
  const addressPlace = __preferredVistosAddressPlaceValueForTest(
    [{
      value: "17",
      rawValue: "17",
      caption: "Adresní místo",
      columnName: "PickupAddressRuian_FK_RecordId"
    }],
    "U Vlečky 726/5c, 617 00 Brno - Komárov"
  );
  assert.equal(addressPlace, "");
}

{
  const addressPlace = __preferredVistosAddressPlaceValueForTest(
    [{
      value: "4 KLUCI OD KOL s.r.o. - 08576726",
      rawValue: "4 KLUCI OD KOL s.r.o. - 08576726",
      caption: "Adresní místo",
      columnName: "PickupAddressRuian"
    }],
    "U Vlečky 726/5c, 617 00 Brno - Komárov"
  );
  assert.equal(addressPlace, "");
}

{
  const addressPlace = __preferredVistosAddressPlaceValueForTest(
    [{
      value: "U Vlečky 726/5c, 617 00 Brno - Komárov",
      rawValue: "U Vlečky 726/5c, 617 00 Brno - Komárov",
      caption: "Adresní místo",
      columnName: "PickupAddressRuian"
    }],
    "Stanoviště nesmí být fallback"
  );
  assert.equal(addressPlace, "U Vlečky 726/5c, 617 00 Brno - Komárov");
}

{
  const issues = __addressPlaceQualityIssuesForTest({
    addressPlaceRaw: "U Vlečky 726/5c, 617 00 Brno - Komárov",
    addressRaw: "4 KLUCI OD KOL s.r.o. - 08576726",
    siteName: "4 KLUCI OD KOL s.r.o. - 08576726"
  });
  assert.equal(issues.some((issue) => issue.type === "address-place-loading-address-mismatch"), false);
}

{
  const issues = __addressPlaceQualityIssuesForTest({
    addressPlaceRaw: "Brno, Ponava, Štefánikova 105/35, PSČ 60200",
    addressRaw: "Milan Procházka - 62089765"
  });
  assert.equal(issues.some((issue) => issue.type === "address-place-loading-address-mismatch"), false);
}

{
  const issues = __addressPlaceQualityIssuesForTest({
    addressPlaceRaw: "Brno, Ponava, Štefánikova 105/35, PSČ 60200",
    addressRaw: "Olomouc, Hodolany, Tovární 12"
  });
  assert.equal(issues.some((issue) => issue.type === "address-place-loading-address-mismatch"), true);
}

{
  const issues = __addressPlaceQualityIssuesForTest({
    addressPlaceRaw: "",
    addressRaw: "U Vlečky 726/5c, 617 00 Brno - Komárov",
    siteName: "Stanoviště nesmí být Adresní místo"
  });
  assert.equal(issues.some((issue) => issue.type === "missing-address-place"), true);
}

{
  const sourceRows = Array.from({ length: 181 }, (_, index) => ({ Id: String(index + 1) }));
  const loadedIds = [];
  const enriched = await __enrichVistosRowsByIdForTest({
    rows: sourceRows,
    maxRows: 1000,
    concurrency: 4,
    loadDetail: async (_env, _session, _entityName, id) => {
      loadedIds.push(id);
      return {
        row: {
          Id: id,
          __vistosAddressPlaceRaw: `Brno, Testovací ${id}, PSČ 60200`
        }
      };
    }
  });
  assert.equal(enriched.diagnostics.totalRows, 181);
  assert.equal(enriched.diagnostics.requested, 181);
  assert.equal(enriched.diagnostics.succeeded, 181);
  assert.equal(enriched.diagnostics.skipped, 0);
  assert.equal(enriched.diagnostics.capped, false);
  assert.equal(new Set(loadedIds).size, 181);
  assert.equal(enriched.rows[180].__vistosAddressPlaceRaw, "Brno, Testovací 181, PSČ 60200");
}

{
  const sourceRows = Array.from({ length: 181 }, (_, index) => ({ Id: String(index + 1) }));
  const capped = await __enrichVistosRowsByIdForTest({
    rows: sourceRows,
    maxRows: 150,
    loadDetail: async (_env, _session, _entityName, id) => ({ row: { Id: id } })
  });
  assert.equal(capped.diagnostics.requested, 150);
  assert.equal(capped.diagnostics.skipped, 31);
  assert.equal(capped.diagnostics.capped, true);
  assert.equal(capped.rows[150].__vistosDetailEnrichmentSkipped, true);
}

{
  assert.equal(__collectionRoutesSiteAddressTextForTest({
    addressPlaceRaw: "Brno, Komárov, Plotní 471/22, PSČ 60200",
    addressRaw: "bikeplac s.r.o. - provozovna Plotní - Brno,Plotní 471/22"
  }, "vistos"), "Brno, Komárov, Plotní 471/22, PSČ 60200");
  assert.equal(__collectionRoutesSiteAddressTextForTest({
    addressPlaceRaw: "",
    addressRaw: "Technická adresa nesmí být fallback"
  }, "vistos"), "");
  assert.equal(__collectionRoutesSiteAddressTextForTest({
    addressRaw: "Ruční importní adresa"
  }, "manual"), "Ruční importní adresa");
}

{
  const parts = __vistosAddressPartsFromAddressPlaceForTest("Brno, Komárov, U vlečky 726/5c, PSČ 61700");
  assert.equal(parts.addressCity, "Brno");
  assert.equal(parts.addressStreet, "U vlečky 726/5c");
  assert.equal(parts.addressPostalCode, "61700");
}

{
  const rawAddressPlace = JSON.stringify({
    CityName: "Brno",
    CityPartName: "Komárov",
    StreetName: "U vlečky",
    HouseNumber: "726",
    OrientationNumber: "5c",
    PostalCode: "61700",
    Caption1: "Brno, Komárov, U vlečky 726/5c, PSČ 61700"
  });
  const addressPlace = __preferredVistosAddressPlaceValueForTest([{
    value: rawAddressPlace,
    rawValue: rawAddressPlace,
    caption: "Adresní místo",
    columnName: "PickupAddressRuian"
  }]);
  const parts = __vistosAddressPartsFromAddressPlaceForTest(rawAddressPlace);
  assert.equal(addressPlace, "Brno, Komárov, U vlečky 726/5c, PSČ 61700");
  assert.equal(parts.addressCity, "Brno");
  assert.equal(parts.addressStreet, "U vlečky 726/5c");
  assert.equal(parts.addressPostalCode, "61700");
}

{
  const rawAddressPlace = JSON.stringify({
    Caption: "Company",
    CityName: "Brno",
    CityPartName: "Komárov",
    StreetName: "U vlečky",
    HouseNumber: "726",
    OrientationNumber: "5c",
    PostalCode: "61700"
  });
  const addressPlace = __preferredVistosAddressPlaceValueForTest([{
    value: rawAddressPlace,
    rawValue: rawAddressPlace,
    caption: "Adresní místo",
    columnName: "PickupAddressRuian"
  }]);
  const parts = __vistosAddressPartsFromAddressPlaceForTest(rawAddressPlace);
  assert.equal(addressPlace, "Brno, Komárov, U vlečky 726/5c, PSČ 61700");
  assert.equal(parts.addressCity, "Brno");
  assert.equal(parts.addressStreet, "U vlečky 726/5c");
  assert.equal(parts.addressPostalCode, "61700");
}

{
  const parts = __vistosAddressPartsFromAddressPlaceForTest("U Vlečky 726/5c, 617 00 Brno - Komárov");
  assert.equal(parts.addressCity, "Brno");
  assert.equal(parts.addressStreet, "U Vlečky 726/5c");
  assert.equal(parts.addressPostalCode, "61700");
}

{
  const preview = __buildVistosKommunalPreviewForTest({
    today: new Date("2026-07-07T00:00:00.000Z"),
    contracts: [{
      Id: "7337",
      ContractNumber: "2025-0265 SPIU",
      Directory_FK_RecordId: "08576726",
      Directory_FK_Caption: "4 KLUCI OD KOL s.r.o. - 08576726",
      Nakladkovaadresa_FK_RecordId: "site-7337",
      Nakladkovaadresa_FK_Caption: "U Vlečky 726/5c, 617 00 Brno - Komárov",
      StartDate: "2026-07-01"
    }],
    contractRows: [{
      Id: "row-7337",
      Contract_FK_RecordId: "7337",
      Product_FK_RecordId: "product-sko",
      PickupAddressRuian_Caption: "Company",
      PickupAddressRuian_FK_RecordId: "17",
      __vistosAddressPlaceRaw: "Brno, Komárov, U vlečky 726/5c, PSČ 61700",
      Stanoviste: "U Vlečky 726/5c, 617 00 Brno - Komárov",
      CustomerManager_FK_Caption: "Jana Nováková",
      CustomerManagerMobile: "+420 777 111 222",
      CustomerManagerEmail: "jana.novakova@example.cz",
      StartDate: "2026-07-01"
    }],
    products: [{
      Id: "product-sko",
      Caption: "SKO / 200301 240 l 1x30",
      Name: "SKO / 200301 240 l 1x30",
      Quantity: "1"
    }],
    consistencyFields: {
      fields: {
        customerManagerName: {
          confirmed: true,
          columns: [{ entityName: "ContractRow", columnName: "CustomerManager_FK" }]
        },
        customerManagerMobile: {
          confirmed: true,
          columns: [{ entityName: "ContractRow", columnName: "CustomerManagerMobile" }]
        },
        customerManagerEmail: {
          confirmed: true,
          columns: [{ entityName: "ContractRow", columnName: "CustomerManagerEmail" }]
        },
        addressStreet: {
          confirmed: true,
          columns: [{ entityName: "ContractRow", columnName: "SvozovaAdresaUlice" }]
        },
        addressCity: {
          confirmed: true,
          columns: [{ entityName: "ContractRow", columnName: "SvozovaAdresaMesto" }]
        },
        addressPostalCode: {
          confirmed: true,
          columns: [{ entityName: "ContractRow", columnName: "SvozovaAdresaPsc" }]
        }
      }
    }
  });
  const row = preview.rows[0];
  assert.equal(row.addressPlaceRaw, "Brno, Komárov, U vlečky 726/5c, PSČ 61700");
  assert.equal(row.addressStreet, "U vlečky 726/5c");
  assert.equal(row.addressCity, "Brno");
  assert.equal(row.addressPostalCode, "61700");
  assert.equal(row.stationName, "U Vlečky 726/5c, 617 00 Brno - Komárov");
  assert.equal(row.customerManagerName, "Jana Nováková");
  assert.equal(row.customerManagerMobile, "+420 777 111 222");
  assert.equal(row.customerManagerEmail, "jana.novakova@example.cz");
  assert.equal(row.issues.some((issue) => issue.type === "missing-address-place"), false);
}

{
  const preview = __buildVistosKommunalPreviewForTest({
    today: new Date("2026-07-15T00:00:00.000Z"),
    contracts: [{
      Id: "bikeplac",
      ContractNumber: "2025-0310 SPLI",
      Directory_FK_RecordId: "29253039",
      Directory_FK_Caption: "bikeplac s.r.o. - 29253039",
      Nakladkovaadresa_FK_RecordId: "site-bikeplac",
      Nakladkovaadresa_FK_Caption: "bikeplac s.r.o. - provozovna Plotní - Brno,Plotní 471/22",
      StartDate: "2026-07-01"
    }],
    contractRows: [{
      Id: "row-bikeplac",
      Contract_FK_RecordId: "bikeplac",
      Product_FK_RecordId: "product-bikeplac",
      Stanoviste: "Plotní 22, Brno",
      StartDate: "2026-07-01"
    }],
    products: [{
      Id: "product-bikeplac",
      Caption: "SKO / 200301 240 l 1x14",
      Name: "SKO / 200301 240 l 1x14",
      Quantity: "1"
    }]
  });
  assert.equal(preview.rows[0].issues.some((issue) => issue.type === "missing-address-place"), true);
  assert.equal(preview.routeDraftRows.length, 0);
}

{
  const preview = __buildVistosKommunalPreviewForTest({
    today: new Date("2026-07-15T00:00:00.000Z"),
    contracts: [{
      Id: "read-failed",
      ContractNumber: "READ-FAILED",
      Directory_FK_RecordId: "customer-read-failed",
      Directory_FK_Caption: "Test načtení",
      Nakladkovaadresa_FK_RecordId: "site-read-failed",
      Nakladkovaadresa_FK_Caption: "Technická adresa",
      StartDate: "2026-07-01"
    }],
    contractRows: [{
      Id: "row-read-failed",
      Contract_FK_RecordId: "read-failed",
      Product_FK_RecordId: "product-read-failed",
      __vistosDetailEnrichmentFailed: true,
      StartDate: "2026-07-01"
    }],
    products: [{
      Id: "product-read-failed",
      Caption: "SKO / 200301 240 l 1x7",
      Name: "SKO / 200301 240 l 1x7",
      Quantity: "1"
    }]
  });
  assert.equal(preview.rows[0].issues.some((issue) => issue.type === "address-place-read-incomplete"), true);
  assert.equal(preview.rows[0].issues.some((issue) => issue.type === "missing-address-place"), false);
  assert.equal(preview.routeDraftRows.length, 0);
}

{
  const watchdog = __buildVistosSvozKaiserWatchdogForTest({
    rows: [{
      svozKaiserIncluded: true,
      siteKey: "vistos-site-bikeplac",
      customerName: "bikeplac s.r.o. - 29253039",
      siteName: "Plotní 22, Brno",
      contractNumber: "2025-0310 SPLI",
      issues: [{
        type: "missing-address-place",
        severity: "error",
        message: "Chybí Adresní místo."
      }]
    }],
    summary: { contractCount: 1, itemCount: 1 },
    metadata: {
      svozKaiserField: {
        confirmed: true,
        entityName: "ContractRow",
        columnName: "SvozKaiser",
        caption: "Svoz Kaiser"
      }
    }
  });
  assert.equal(watchdog.summary.checkedRows, 1);
  assert.equal(watchdog.summary.errorCount, 1);
  assert.equal(watchdog.issueSummary[0].issueType, "missing-address-place");
  assert.equal(watchdog.siteAlerts[0].customerName, "bikeplac s.r.o. - 29253039");
}

{
  [
    "Výzva",
    "Vyzva/na výzvu",
    "Podle telefonické výzvy",
    "Na zavolání",
    "Dle potřeby",
    "Na vyžádání",
    "Na objednání"
  ].forEach((value) => {
    assert.equal(__textLooksLikeOnDemandCollectionServiceForTest(value), true, value);
  });
  assert.equal(__textLooksLikeOnDemandCollectionServiceForTest("Vyzvednutí nádoby ve skladu"), false);
}

{
  const preview = __buildVistosKommunalPreviewForTest({
    today: new Date("2026-07-10T12:00:00.000Z"),
    contracts: [{
      Id: "nova-bystrice",
      ContractNumber: "OSPAP-NA-VYZVU",
      Directory_FK_RecordId: "ospap",
      Directory_FK_Caption: "OSPAP s.r.o.",
      Nakladkovaadresa_FK_RecordId: "site-nova-bystrice",
      Nakladkovaadresa_FK_Caption: "OSPAP, Vídeňská 121",
      StartDate: "2026-07-10"
    }],
    contractRows: [
      {
        Id: "row-nova-bystrice-unknown",
        Contract_FK_RecordId: "nova-bystrice",
        __vistosAddressPlaceRaw: "Nová Bystřice, Vídeňská 121, PSČ 37833",
        Stanoviste: "OSPAP, Vídeňská 121",
        Description: "Vyzva/na výzvu",
        StartDate: "2026-07-10"
      },
      {
        Id: "row-nova-bystrice-known",
        Contract_FK_RecordId: "nova-bystrice",
        Product_FK_RecordId: "product-on-demand",
        __vistosAddressPlaceRaw: "Nová Bystřice, Vídeňská 121, PSČ 37833",
        Stanoviste: "OSPAP, Vídeňská 121",
        Description: "Dle potřeby",
        StartDate: "2026-07-10"
      }
    ],
    products: [{
      Id: "product-on-demand",
      Caption: "SKO / 200301 240 l 1x7",
      Name: "SKO / 200301 240 l 1x7",
      Quantity: "1"
    }]
  });
  const row = preview.rows[0];
  assert.equal(row.addressPlaceRaw, "Nová Bystřice, Vídeňská 121, PSČ 37833");
  assert.equal(row.stationName, "OSPAP, Vídeňská 121");
  assert.equal(row.note, "Vyzva/na výzvu");
  assert.equal(row.serviceMode, "on_demand");
  assert.equal(row.serviceModeLabel, "Na výzvu");
  assert.equal(row.onDemand, true);
  assert.equal(row.mappingStatus, "on_demand");
  assert.equal(row.frequency, "Na výzvu");
  assert.equal(row.pickupDaysText, "Dle výzvy");
  assert.equal(row.wasteType, "");
  assert.equal(row.containerVolume, 0);
  assert.equal(row.issues.some((issue) => [
    "non-route-contract-row",
    "unknown-product",
    "unknown-waste-type",
    "unknown-frequency",
    "missing-pickup-days",
    "missing-container-volume",
    "item-not-collection-mappable"
  ].includes(issue.type)), false);
  assert.equal(preview.rows[1].wasteType, "SKO");
  assert.equal(preview.rows[1].containerVolume, 240);
  assert.equal(preview.routeDraftRows.length, 0);
}

{
  assert.equal(__collectionRouteSourceVehicleFromFilenameForTest("Středa SUDÁ AI.xls"), "A");
  assert.equal(__collectionRouteSourceVehicleFromFilenameForTest("Měsíční 1x30 AI.xls"), "A");
  assert.equal(__collectionRouteSourceVehicleFromFilenameForTest("TRASY POPELÁŘ - CECIL.xlsx"), "B");
  assert.equal(__collectionRouteSourceVehicleFromFilenameForTest("TRASY M.FLORIÁN.XLSX"), "C");
}

{
  const rows = __buildCollectionRouteSourceRowsForTest({
    parsedFiles: [{ filename: "Středa SUDÁ AI.xls" }],
    rows: [
      {
        sourceFile: "Středa SUDÁ AI.xls",
        sheetName: "List1",
        sourceRoute: "Středa SUDÁ AI",
        sourceRowNumber: 11,
        originalText: "8 | S.A.M.-metallizační společnost, s.r.o. | Brno, Hájecká 12 | Nýdrle 727 933 722 | sudá středa | 1x7 | 240 ltr | 3 | FKU",
        originalDay: "ST",
        originalWeek: "sudý týden",
        suggestedDay: "ST",
        vehicleCode: "C",
        vehicleRegistration: "3BE 2831",
        wasteType: "-",
        wasteCode: "-",
        frequency: "1x7",
        containerVolume: 240,
        containerCount: 3,
        estimatedServiceMinutes: 9,
        estimatedWeightTons: 0,
        qualityIssues: []
      }
    ]
  });

  assert.equal(rows.length, 1);
  assert.equal(rows[0].dayCode, "ST");
  assert.equal(rows[0].weekMode, "sudý týden");
  assert.equal(rows[0].vehicleCode, "A");
  assert.equal(rows[0].metadata.vehicleSource, "source-file");
  assert.equal(rows[0].customerName, "S.A.M.-metallizační společnost, s.r.o.");
  assert.equal(rows[0].addressText, "Brno, Hájecká 12");
}

{
  const payload = __buildCollectionRouteRepairWorkbookForTest({
    sheets: [
      {
        sheetName: "VSECHNY RADKY",
        rows: [
          ["Vsechny aktualni zdrojove radky"],
          ["Cervene bunky jsou jen kontrola"],
          [
            "Priorita",
            "Co opravit",
            "Doporucena oprava",
            "Zakaznik",
            "Stanoviste / adresa",
            "Odpad",
            "Nadoba",
            "Frekvence",
            "Den",
            "Tyden",
            "Auto",
            "Poradi",
            "Vistos stav",
            "Vistos smlouva",
            "Vistos zakaznik",
            "Vistos stanoviste",
            "Problem",
            "Zdrojovy Excel",
            "Zdrojovy list",
            "Zdrojovy radek",
            "Poznamka",
            "Ostra trasa"
          ],
          [
            "2",
            "Vistos match / identifikace",
            "Zkontrolovat",
            "PEPCO Bystrc",
            "náměstí 28.dubna 1069/2",
            "PAPÍR",
            "1× 1100 l",
            "1x7",
            "pondělí",
            "lichý týden",
            "Auto A",
            "611",
            "nenamapováno",
            "-",
            "-",
            "-",
            "čeká na Vistos match",
            "Pondělí LICHÉ AI.xls",
            "List1",
            "33",
            "klíč u rampy",
            "NE"
          ]
        ]
      }
    ]
  });

  assert.equal(payload.batch.source, "13-excel-repair-workbook");
  assert.equal(payload.files.length, 1);
  assert.equal(payload.rows.length, 1);
  assert.equal(payload.rows[0].sourceFile, "Pondělí LICHÉ AI.xls");
  assert.equal(payload.rows[0].sourceSheet, "List1");
  assert.equal(payload.rows[0].sourceRowNumber, 33);
  assert.equal(payload.rows[0].dayCode, "PO");
  assert.equal(payload.rows[0].weekMode, "lichý týden");
  assert.equal(payload.rows[0].vehicleCode, "A");
  assert.equal(payload.rows[0].wasteType, "PAPIR");
  assert.equal(payload.rows[0].wasteCode, "200101");
  assert.equal(payload.rows[0].containerVolume, 1100);
  assert.equal(payload.rows[0].containerCount, 1);
}

// S20: count presence in original page and preview without exposing source values.
{
  const field = columnName => ({ confirmed: true, columns: [{ entityName: "ContractRow", columnName }] });
  const fields = { addressPlace: field("PickupAddressRuian"), pickupDays: field("CollectionDay_FK") };
  const page = (Id, extra = {}) => ({ Id, Contract_FK_RecordId: "contract", ...extra });
  const row = (contractRowId, extra = {}) => ({ contractId: "contract", contractRowId,
    sourceEntity: "ContractRow", svozKaiserIncluded: true, serviceMode: "regular", ...extra });
  const source = [
    page("1", { PickupAddressRuian: "private-place", CollectionDay_FK_Caption: "Mon", Intervalodvozu_FK: "7" }),
    page("2"), page("3"), page("4"), page("5"), page("5"), page("6")
  ];
  const preview = { metadata: { consistencyFields: { fields } }, rows: [
    row("1", { pickupDaysText: "Mon", issues: [{ type: "possible-site-duplicate" }] }),
    row("2", { addressPlaceRaw: "private-filled", frequency: "weekly" }),
    row("3", { serviceMode: "on_demand" }), row("4", { svozKaiserIncluded: false }),
    row("5"), row("6"), row("6"), row("8")
  ] };
  const original = JSON.stringify({ source, preview });
  const check = compareKaiserSourceRows(source, preview);
  assert.equal(check.matched, 3);
  assert.equal(check.possibleDuplicateRows, 1);
  assert.equal(check.ambiguous, 3);
  assert.equal(check.missingInPreview, 1);
  assert.equal(check.missingOnPage, 1);
  assert.equal(check.nonRegular, 1);
  assert.deepEqual(check.address, { presentBoth: 0, pageOnly: 1, previewOnly: 1, absentBoth: 1, unavailable: 0 });
  assert.equal(check.days.presentBoth, 1);
  assert.equal(check.days.absentBoth, 1);
  assert.equal(check.interval.previewOnly, 1);
  assert.equal(check.interval.pageOnly, 1);
  assert.ok(!JSON.stringify(check).includes("private-"));
  assert.equal(JSON.stringify({ source, preview }), original);
  preview.metadata.consistencyFields.readFailed = true;
  const incomplete = compareKaiserSourceRows(source, preview);
  assert.equal(incomplete.address.unavailable, 3);
  assert.equal(incomplete.days.unavailable, 2);
  assert.equal(incomplete.days.absentBoth, 0);
}
