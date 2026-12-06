import { FCC_OPERATING_RULE, fccOperatingWindow } from "../../src/data/collectionRouteFccSchedule.js";
// Approved destinations: src/data/collectionRoutesMantra.js, VÝSYPNÁ MÍSTA.
// Coordinates are existing address points from test migration 0003, not verified gates.
const SITES = [
  { id: "sako-brno", name: "SAKO Brno", address: "Jedovnická 4247/2, 628 00 Brno", latitude: 49.19056218872404, longitude: 16.66621358334898, wasteTypes: ["SKO"], openingHours: "Interní okno 06:00–17:00; ověřit denní a sváteční provoz." },
  { id: "hamburger-recycling-brno", name: "Hamburger Recycling CZ", address: "Pratecká 788/12, 620 00 Brno-Tuřany", latitude: 49.14649687282897, longitude: 16.671452714143694, wasteTypes: ["PAPIR"], openingHours: "06:00–14:30; svátky zavřeno, ověřit provozní kalendář." },
  { id: "fcc-brno", name: "FCC Brno", address: "Líšeňská 2755/35, 636 00 Brno; vjezd z ulice Křtinská", latitude: 49.19774432445633, longitude: 16.664411593633194, wasteTypes: ["PLAST"], openingHours: "Po–Pá 06:00–14:00; soboty, neděle a české svátky zavřeno.", operatingSchedule: FCC_OPERATING_RULE, routingPointStatus: "needs-krtinska-gate-verification" },
  { id: "fertia-blansko", name: "Fertia – kompostárna Blansko", address: "Blansko 2483, 678 01 Blansko", latitude: 49.3476372, longitude: 16.6456418, wasteTypes: ["BIO"], openingHours: "Po/St/Pá: zima 08:00–15:00; léto 08:00–12:00 a 13:00–16:00. Ověřit sezónní výjimky." }
];

function normalized(value) {
  return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase();
}

export function productionDriverDumpSites(stop = {}) {
  const summary = stop.sourceSummary || {};
  const wasteType = normalized(stop.wasteType || summary.wasteType).trim();
  const wasteCode = String(stop.wasteCode || summary.wasteCode || "").replace(/\D/g, "");
  // Lifocolor is discharged separately at SAKO under code 120105.
  const specialSako = wasteCode === "120105";
  const region = normalized([stop.addressText, stop.stationName, stop.customerName,
    summary.region, summary.branchName, summary.siteName, summary.addressPlaceRaw].filter(Boolean).join(" "));
  // Fertia is approved only for BIO Blansko; never infer a destination for another region.
  const bioBlansko = wasteType === "BIO" && region.includes("BLANSKO");
  return SITES.filter((site) => specialSako ? site.id === "sako-brno"
    : site.wasteTypes.includes(wasteType) && (wasteType !== "BIO" || bioBlansko)
      && (site.id !== "fcc-brno" || fccOperatingWindow(stop.routeDate || summary.routeDate).open))
    .map((site) => ({
      ...site,
      wasteTypes: specialSako ? [wasteType || "120105"] : [...site.wasteTypes],
      role: site.id === "fertia-blansko" ? "bio-blansko-only" : "primary",
      routingPointStatus: site.routingPointStatus || "needs-entrance-verification",
      coordinateSource: "existing-address-point",
      // Bratčice is deliberately not selectable without dispatcher approval.
      requiresOperatingHoursVerification: site.id !== "fcc-brno",
      ...(site.id === "fcc-brno" ? { operatingWindow: fccOperatingWindow(stop.routeDate || summary.routeDate) } : {})
    }));
}
