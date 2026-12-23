import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { chooseCheapestRehbarPostOption, evaluateRehbarPostServiceability, extractRehbarShipmentArtifacts, extractRehbarTrackingSnapshot, mapRehbarPostResponse } from "./rehbarpost.ts";

const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/rehbarpost-rates-111111-222222.json", import.meta.url), "utf8"),
) as unknown;

test("maps the captured warehouse and all four courier quotes", () => {
  const mapped = mapRehbarPostResponse(fixture);

  assert.equal(mapped.connected, true);
  assert.equal(mapped.origin, "111111");
  assert.equal(mapped.destination, "222222");
  assert.equal(mapped.warehouses.length, 1);
  assert.equal(mapped.warehouses[0].city, "Synthetic Origin City");
  assert.equal(mapped.warehouses[0].pinCode, "111111");
  assert.equal(mapped.warehouses[0].isDefault, true);
  assert.equal(mapped.rates.length, 4);
  assert.deepEqual(
    mapped.rates.map((rate) => rate.courier),
    [
      "Rehbar Express 2 Kg",
      "Delhivery Surface 5kg",
      "India Post 2Kg",
      "Delhivery Express",
    ],
  );
});

test("preserves top-level and India Post nested tariff amounts separately", () => {
  const mapped = mapRehbarPostResponse(fixture);
  const indiaPost = mapped.rates.find((rate) => rate.carrier === "indiapost");

  assert.ok(indiaPost);
  assert.equal(indiaPost.forwardCharge, 224);
  assert.equal(indiaPost.rtoCharge, 0);
  assert.equal(indiaPost.codCharge, 40);
  assert.equal(indiaPost.tariff?.baseTariff, 140);
  assert.equal(indiaPost.tariff?.tax, 26);
  assert.equal(indiaPost.tariff?.total, 166);
  assert.equal(indiaPost.tariff?.codCharge, 0);
  assert.equal(indiaPost.tariff?.serviceable, true);
  assert.equal(indiaPost.tariff?.currency, "INR");
  assert.equal(indiaPost.discrepancies.forwardVsNestedTariffTotal, true);
  assert.equal(indiaPost.discrepancies.codVsNestedTariff, true);
});

test("flags provider weight-field differences without recalculating them", () => {
  const mapped = mapRehbarPostResponse(fixture);
  const rehbar = mapped.rates[0];
  const delhiveryExpress = mapped.rates[3];

  assert.equal(rehbar.maxWeightKg, 2);
  assert.equal(rehbar.applicableWeightKg, 5);
  assert.equal(rehbar.discrepancies.applicableWeightAboveMaxWeight, true);
  assert.equal(delhiveryExpress.maxWeightKg, 0.5);
  assert.equal(delhiveryExpress.applicableWeightKg, 5);
  assert.equal(delhiveryExpress.discrepancies.applicableWeightAboveMaxWeight, true);
});

test("maps provider eligibility flags without treating a quote as a shipment", () => {
  const mapped = mapRehbarPostResponse(fixture);
  const rehbar = mapped.rates[0];

  assert.deepEqual(rehbar.eligibility, {
    pickup: true,
    prepaid: true,
    cod: true,
  });
  assert.equal(rehbar.rtoCharge, 140);
  assert.equal(rehbar.tariff, null);
});

test("handles missing or malformed response sections safely", () => {
  const mapped = mapRehbarPostResponse({ connected: false });

  assert.equal(mapped.connected, false);
  assert.deepEqual(mapped.warehouses, []);
  assert.deepEqual(mapped.rates, []);
});


test("prepaid pricing excludes the provider COD charge", async () => {
  const { calculateRehbarPostPrice } = await import("./rehbarpost.ts");
  const mapped = mapRehbarPostResponse(fixture);
  const rehbar = mapped.rates[0];
  const price = calculateRehbarPostPrice(rehbar, "prepaid");

  assert.equal(price.available, true);
  if (!price.available) return;
  assert.equal(price.forwardCharge, 140);
  assert.equal(price.codCharge, 0);
  assert.equal(price.totalCustomerCharge, 140);
  assert.equal(price.rtoCharge, 140);
  assert.equal(price.additionalWeightCharge, null);
});

test("COD pricing adds codCharges exactly once", async () => {
  const { calculateRehbarPostPrice } = await import("./rehbarpost.ts");
  const mapped = mapRehbarPostResponse(fixture);
  const rehbar = mapped.rates[0];
  const price = calculateRehbarPostPrice(rehbar, "cod");

  assert.equal(price.available, true);
  if (!price.available) return;
  assert.equal(price.forwardCharge, 140);
  assert.equal(price.codCharge, 40);
  assert.equal(price.totalCustomerCharge, 180);
  assert.equal(price.rtoCharge, 140);
});

test("provider-ineligible payment modes are not offered", async () => {
  const { calculateRehbarPostPrice } = await import("./rehbarpost.ts");
  const mapped = mapRehbarPostResponse(fixture);
  const modified = {
    ...mapped.rates[0],
    eligibility: { pickup: true, prepaid: true, cod: false },
  };
  const price = calculateRehbarPostPrice(modified, "cod");

  assert.equal(price.available, false);
  assert.equal(price.totalCustomerCharge, null);
});

test("India Post quote discrepancy is surfaced for confirmation, not silently reconciled", async () => {
  const { calculateRehbarPostPrice } = await import("./rehbarpost.ts");
  const mapped = mapRehbarPostResponse(fixture);
  const indiaPost = mapped.rates.find((rate) => rate.carrier === "indiapost");
  assert.ok(indiaPost);
  const prepaid = calculateRehbarPostPrice(indiaPost, "prepaid");
  const cod = calculateRehbarPostPrice(indiaPost, "cod");

  assert.equal(prepaid.available, true);
  if (prepaid.available) {
    assert.equal(prepaid.totalCustomerCharge, 224);
    assert.equal(prepaid.requiresProviderConfirmation, true);
  }
  assert.equal(cod.available, true);
  if (cod.available) {
    assert.equal(cod.totalCustomerCharge, 264);
    assert.equal(cod.requiresProviderConfirmation, true);
  }
});


test("serviceability returns quote options and flags unresolved weight differences", () => {
  const mapped = mapRehbarPostResponse(fixture);
  const result = evaluateRehbarPostServiceability(mapped.rates, "prepaid");

  assert.equal(result.status, "quote_available");
  assert.equal(result.quoteAvailableCount, 1);
  assert.equal(result.needsConfirmationCount, 3);
  assert.equal(result.options[0].status, "needs_confirmation");
  assert.equal(result.options[1].status, "quote_available");
  assert.equal(result.options[2].status, "needs_confirmation");
  assert.equal(result.options[3].status, "needs_confirmation");
});

test("serviceability blocks explicitly disabled pickup, payment, and tariff routes", () => {
  const mapped = mapRehbarPostResponse(fixture);
  const rate = mapped.rates[0];
  const blocked = [
    { ...rate, eligibility: { pickup: false, prepaid: true, cod: true } },
    { ...rate, eligibility: { pickup: true, prepaid: false, cod: true } },
    { ...rate, tariff: { serviceable: false, chargeableWeightGrams: null, baseTariff: null, tax: null, total: null, codCharge: null, currency: null, error: null, note: null } },
  ];
  const result = evaluateRehbarPostServiceability(blocked, "prepaid");

  assert.equal(result.status, "unavailable");
  assert.equal(result.unavailableCount, 3);
  assert.ok(result.options.every((option) => option.status === "unavailable"));
});

test("serviceability treats missing eligibility and empty rate lists conservatively", () => {
  const mapped = mapRehbarPostResponse(fixture);
  const unknown = {
    ...mapped.rates[0],
    eligibility: { pickup: null, prepaid: null, cod: null },
    discrepancies: {
      ...mapped.rates[0].discrepancies,
      applicableWeightAboveMaxWeight: false,
    },
  };
  const uncertain = evaluateRehbarPostServiceability([unknown], "cod");
  const empty = evaluateRehbarPostServiceability([], "prepaid");

  assert.equal(uncertain.status, "needs_confirmation");
  assert.equal(uncertain.options[0].status, "needs_confirmation");
  assert.equal(empty.status, "unavailable");
  assert.equal(empty.quoteAvailableCount, 0);
  assert.match(empty.message, /no courier quotes/i);
});

test("COD payment split collects delivery online and only the product balance on delivery", async () => {
  const { splitRehbarPostPayment } = await import("./rehbarpost.ts");
  const mapped = mapRehbarPostResponse(fixture);
  const cod = splitRehbarPostPayment(mapped.rates[0], "cod", 1200);
  const prepaid = splitRehbarPostPayment(mapped.rates[0], "prepaid", 1200);
  assert.equal(cod.available, true);
  assert.equal(cod.deliveryChargeDueOnline, 180);
  assert.equal(cod.productAmountDueOnDelivery, 1200);
  assert.match(cod.paymentInstruction, /delivery charges online/i);
  assert.match(cod.paymentInstruction, /product amount on delivery/i);
  assert.equal(prepaid.deliveryChargeDueOnline, 140);
  assert.equal(prepaid.productAmountDueOnDelivery, 0);
});

test("checkout quote validation accepts only the same fresh eligible rate and amount", async () => {
  const { validateRehbarCheckoutQuoteSelection } = await import("./rehbarpost.ts");
  const selection = { parcel: 1, parcelCount: 1, destination: "222222", weight: 2, paymentMode: "cod" as const, rateId: "rate-1", courier: "Rehbar Express", deliveryChargeDueOnline: 180 };
  const fresh = { destination: "222222", weight: 2, paymentMode: "cod" as const, options: [{ rateId: "rate-1", courier: "Rehbar Express", status: "quote_available", deliveryChargeDueOnline: 180 }] };
  assert.equal(validateRehbarCheckoutQuoteSelection(selection, fresh, { destination: "222222", weight: 2, paymentMode: "cod" }).valid, true);
  assert.equal(validateRehbarCheckoutQuoteSelection(selection, { ...fresh, options: [{ ...fresh.options[0], deliveryChargeDueOnline: 181 }] }, { destination: "222222", weight: 2, paymentMode: "cod" }).valid, false);
  assert.equal(validateRehbarCheckoutQuoteSelection(selection, fresh, { destination: "190002", weight: 2, paymentMode: "cod" }).valid, false);
  assert.equal(validateRehbarCheckoutQuoteSelection(selection, { ...fresh, options: [{ ...fresh.options[0], status: "needs_confirmation" }] }, { destination: "222222", weight: 2, paymentMode: "cod" }).valid, false);
});

test("automatically chooses the cheapest fully eligible courier",()=>{
 const chosen=chooseCheapestRehbarPostOption([
  {rateId:"high",courier:"Courier B",status:"quote_available",deliveryChargeDueOnline:250},
  {rateId:"uncertain",courier:"Courier C",status:"quote_available",deliveryChargeDueOnline:1,requiresProviderConfirmation:true},
  {rateId:"low",courier:"Courier A",status:"quote_available",deliveryChargeDueOnline:140},
  {rateId:"blocked",courier:"Courier D",status:"unavailable",deliveryChargeDueOnline:0},
 ]);
 assert.equal(chosen?.rateId,"low");
});
test("does not auto-select unconfirmed or unavailable couriers",()=>{
 assert.equal(chooseCheapestRehbarPostOption([
  {rateId:"uncertain",courier:"Courier C",status:"quote_available",deliveryChargeDueOnline:1,requiresProviderConfirmation:true},
  {rateId:"blocked",courier:"Courier D",status:"unavailable",deliveryChargeDueOnline:0},
 ]),null);
});

test("automatically chooses the cheapest fully eligible courier",()=>{
 const chosen=chooseCheapestRehbarPostOption([
  {rateId:"high",courier:"Courier B",status:"quote_available",deliveryChargeDueOnline:250},
  {rateId:"uncertain",courier:"Courier C",status:"quote_available",deliveryChargeDueOnline:1,requiresProviderConfirmation:true},
  {rateId:"low",courier:"Courier A",status:"quote_available",deliveryChargeDueOnline:140},
  {rateId:"blocked",courier:"Courier D",status:"unavailable",deliveryChargeDueOnline:0},
 ]);
 assert.equal(chosen?.rateId,"low");
});
test("does not auto-select unconfirmed or unavailable couriers",()=>{
 assert.equal(chooseCheapestRehbarPostOption([
  {rateId:"uncertain",courier:"Courier C",status:"quote_available",deliveryChargeDueOnline:1,requiresProviderConfirmation:true},
  {rateId:"blocked",courier:"Courier D",status:"unavailable",deliveryChargeDueOnline:0},
 ]),null);
});


test("extracts AWB and HTTPS shipping label links from nested booking responses", () => {
 const artifacts = extractRehbarShipmentArtifacts({ data: { shipment: { awbNumber: "RP123456789", label: { pdfUrl: "https://cdn.rehbarpost.com/labels/RP123456789.pdf" } } } });
 assert.equal(artifacts.awb, "RP123456789");
 assert.equal(artifacts.labelUrl, "https://cdn.rehbarpost.com/labels/RP123456789.pdf");
 assert.equal(artifacts.labelStatus, "available");
});

test("does not invent label URLs or accept insecure/non-URL label fields", () => {
 const artifacts = extractRehbarShipmentArtifacts({ shipment: { awb: "RP987654321", labelUrl: "javascript:alert(1)" } });
 assert.equal(artifacts.awb, "RP987654321");
 assert.equal(artifacts.labelUrl, null);
 assert.equal(artifacts.labelStatus, "not_returned");
});


test("extracts a shipment status and scan history while preserving provider-specific details separately", () => {
 const snapshot = extractRehbarTrackingSnapshot({
  data: { shipmentStatus: "In Transit", trackingHistory: [
   { status: "Picked Up", location: "Srinagar Hub", timestamp: "2026-12-18T10:00:00Z" },
   { activity: "Departed hub", city: "Jammu", dateTime: "2026-12-18T18:30:00Z" },
  ] },
 });
 assert.equal(snapshot.status, "In Transit");
 assert.equal(snapshot.events.length, 2);
 assert.equal(snapshot.events[0].status, "Picked Up");
 assert.equal(snapshot.events[0].location, "Srinagar Hub");
 assert.equal(snapshot.events[1].description, "Departed hub");
 assert.equal(snapshot.events[1].location, "Jammu");
});

test("tracking response without recognized fields remains safe and empty", () => {
 assert.deepEqual(extractRehbarTrackingSnapshot({ data: { reference: "RP-123" } }), { status: null, events: [] });
});
