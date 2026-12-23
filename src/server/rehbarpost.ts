type RehbarPostTestInput = {
  destination: string;
  weight: number;
  orderValue: number;
  paymentMode: "cod" | "prepaid";
};

type RehbarPostEnv = {
  REHBARPOST_API_KEY?: string;
  REHBARPOST_ORIGIN_PIN?: string;
};

type JsonRecord = Record<string, unknown>;

const API_BASE = "https://api.rehbarpost.com";
const REQUEST_TIMEOUT_MS = 12_000;

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as JsonRecord
    : {};
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

/**
 * Maps the provider's observed response without inventing tariff rules.
 * Raw values and nested tariff amounts remain separate because the sample
 * response contains conflicting top-level and nested prices.
 */
export function mapRehbarPostResponse(response: unknown) {
  const root = asRecord(response);
  const warehouseEnvelope = asRecord(root.warehouses);
  const ratesEnvelope = asRecord(root.rates);
  const warehouseRows = Array.isArray(warehouseEnvelope.warehouses)
    ? warehouseEnvelope.warehouses
    : [];
  const rateRows = Array.isArray(ratesEnvelope.rates) ? ratesEnvelope.rates : [];

  return {
    connected: root.connected === true,
    origin: asString(root.origin),
    destination: asString(root.destination),
    warehouses: warehouseRows.map((value) => {
      const warehouse = asRecord(value);
      return {
        id: asString(warehouse._id),
        name: asString(warehouse.name),
        city: asString(warehouse.city),
        state: asString(warehouse.state),
        pinCode: asString(warehouse.pinCode),
        isDefault: asBoolean(warehouse.default),
        isActive: asBoolean(warehouse.active),
      };
    }),
    rates: rateRows.map((value) => {
      const rate = asRecord(value);
      const meta = asRecord(rate.meta);
      const tariff = asRecord(meta.tariff);
      const forward = asNumber(rate.forward);
      const codCharge = asNumber(rate.codCharges);
      const tariffTotal = asNumber(tariff.total);
      const tariffCodCharge = asNumber(tariff.codCharges);
      const maxWeight = asNumber(rate.maxWeight);
      const applicableWeight = asNumber(rate.applicableWeight);

      return {
        rateId: asString(rate.rateId),
        carrier: asString(rate.carrier),
        courier: asString(rate.courier),
        shippingMode: asString(rate.shippingMode),
        zone: asString(rate.zone),
        maxWeightKg: maxWeight,
        applicableWeightKg: applicableWeight,
        forwardCharge: forward,
        rtoCharge: asNumber(rate.rto),
        codCharge,
        eligibility: {
          pickup: asBoolean(meta.pickup),
          prepaid: asBoolean(meta.prepaid),
          cod: asBoolean(meta.cod),
        },
        hubs: {
          pickup: asRecord(meta.pickupHub),
          delivery: asRecord(meta.deliveryHub),
        },
        tariff: Object.keys(tariff).length ? {
          serviceable: asBoolean(tariff.serviceability),
          chargeableWeightGrams: asNumber(tariff.chargeableWeight),
          baseTariff: asNumber(tariff.baseTariff),
          tax: asNumber(tariff.tax),
          total: tariffTotal,
          codCharge: tariffCodCharge,
          currency: asString(tariff.currency),
          error: asString(meta.tariffError),
          note: asString(meta.note),
        } : null,
        discrepancies: {
          forwardVsNestedTariffTotal:
            forward !== null && tariffTotal !== null && forward !== tariffTotal,
          codVsNestedTariff:
            codCharge !== null && tariffCodCharge !== null && codCharge !== tariffCodCharge,
          applicableWeightAboveMaxWeight:
            maxWeight !== null && applicableWeight !== null && applicableWeight > maxWeight,
        },
      };
    }),
  };
}


export type RehbarPaymentMode = "cod" | "prepaid";

export type RehbarServiceabilityOption = {
  rateId: string | null;
  courier: string | null;
  status: "quote_available" | "unavailable" | "needs_confirmation";
  reasons: string[];
  weightConfirmationRequired: boolean;
};

/**
 * Evaluates only serviceability signals actually returned by Rehbar Post.
 * A returned rate is a quote, not a booked shipment. Explicit pickup,
 * payment, or tariff ineligibility blocks an option. Missing eligibility
 * remains unconfirmed; conflicting weight fields are surfaced, not guessed.
 */
export function evaluateRehbarPostServiceability(
  rates: ReturnType<typeof mapRehbarPostResponse>["rates"],
  paymentMode: RehbarPaymentMode,
) {
  const options: RehbarServiceabilityOption[] = rates.map((rate) => {
    const reasons: string[] = [];
    const paymentEligible = rate.eligibility[paymentMode];
    let blocked = false;
    let unconfirmed = false;

    if (rate.eligibility.pickup === false) {
      blocked = true;
      reasons.push("Pickup is not enabled for this courier.");
    } else if (rate.eligibility.pickup === null) {
      unconfirmed = true;
      reasons.push("Pickup eligibility was not supplied by the provider.");
    }

    if (paymentEligible === false) {
      blocked = true;
      reasons.push(`This courier is not enabled for ${paymentMode.toUpperCase()}.`);
    } else if (paymentEligible === null) {
      unconfirmed = true;
      reasons.push(`${paymentMode.toUpperCase()} eligibility was not supplied by the provider.`);
    }

    if (rate.tariff?.serviceable === false) {
      blocked = true;
      reasons.push("The provider tariff explicitly marks this route as not serviceable.");
    }

    const weightConfirmationRequired = rate.discrepancies.applicableWeightAboveMaxWeight;
    if (weightConfirmationRequired) {
      unconfirmed = true;
      reasons.push("The provider's maxWeight and applicableWeight fields conflict; confirm the weight rule with Rehbar Post.");
    }

    return {
      rateId: rate.rateId,
      courier: rate.courier,
      status: (blocked ? "unavailable" : unconfirmed ? "needs_confirmation" : "quote_available") as RehbarServiceabilityOption["status"],
      reasons,
      weightConfirmationRequired,
    };
  });

  const quoteAvailableCount = options.filter((option) => option.status === "quote_available").length;
  const needsConfirmationCount = options.filter((option) => option.status === "needs_confirmation").length;
  const status = quoteAvailableCount > 0
    ? "quote_available"
    : needsConfirmationCount > 0
      ? "needs_confirmation"
      : "unavailable";

  return {
    paymentMode,
    status,
    options,
    quoteAvailableCount,
    needsConfirmationCount,
    unavailableCount: options.filter((option) => option.status === "unavailable").length,
    message: rates.length === 0
      ? "The provider returned no courier quotes for this origin, destination, weight and payment mode."
      : status === "quote_available"
        ? "The provider returned eligible courier quotes for this request. This does not book a shipment."
        : status === "needs_confirmation"
          ? "Courier availability could not be fully confirmed from the returned eligibility and weight fields."
          : "No returned courier option is eligible for this pickup and payment mode.",
  };
}


/**
 * Calculates only the charges explicitly present in the provider quote.
 * COD is added only for COD orders. RTO and nested tariff values are
 * informational and are never silently added to the forward customer charge.
 */
export function calculateRehbarPostPrice(
  rate: ReturnType<typeof mapRehbarPostResponse>["rates"][number],
  paymentMode: RehbarPaymentMode,
) {
  const eligible = rate.eligibility[paymentMode];
  if (eligible === false) {
    return {
      available: false as const,
      reason: `This courier quote is not enabled for ${paymentMode.toUpperCase()}.`,
      paymentMode,
      forwardCharge: rate.forwardCharge,
      codCharge: paymentMode === "cod" ? rate.codCharge : 0,
      totalCustomerCharge: null,
      rtoCharge: rate.rtoCharge,
      additionalWeightCharge: null,
      requiresProviderConfirmation: false,
    };
  }

  if (eligible === null || rate.forwardCharge === null ||
      (paymentMode === "cod" && rate.codCharge === null)) {
    return {
      available: false as const,
      reason: "The provider response is missing required eligibility or price data.",
      paymentMode,
      forwardCharge: rate.forwardCharge,
      codCharge: paymentMode === "cod" ? rate.codCharge : 0,
      totalCustomerCharge: null,
      rtoCharge: rate.rtoCharge,
      additionalWeightCharge: null,
      requiresProviderConfirmation: true,
    };
  }

  const codCharge = paymentMode === "cod" ? rate.codCharge! : 0;
  return {
    available: true as const,
    reason: null,
    paymentMode,
    forwardCharge: rate.forwardCharge,
    codCharge,
    totalCustomerCharge: Number((rate.forwardCharge + codCharge).toFixed(2)),
    rtoCharge: rate.rtoCharge,
    // The API sample does not expose a separately-priced additional-weight
    // component or a reliable slab schedule. Never estimate one locally.
    additionalWeightCharge: null,
    requiresProviderConfirmation:
      rate.discrepancies.forwardVsNestedTariffTotal ||
      rate.discrepancies.codVsNestedTariff ||
      rate.discrepancies.applicableWeightAboveMaxWeight,
  };
}

export function splitRehbarPostPayment(
  rate: ReturnType<typeof mapRehbarPostResponse>["rates"][number],
  paymentMode: RehbarPaymentMode,
  productAmount: number,
) {
  if (!Number.isFinite(productAmount) || productAmount < 0) throw new Error("Product amount must be valid.");
  const delivery = calculateRehbarPostPrice(rate, paymentMode);
  return {
    available: delivery.available,
    deliveryChargeDueOnline: delivery.totalCustomerCharge,
    productAmountDueOnDelivery: paymentMode === "cod" ? Number(productAmount.toFixed(2)) : 0,
    paymentInstruction: paymentMode === "cod"
      ? "Pay delivery charges online; pay the remaining product amount on delivery."
      : "Pay the product amount and delivery charges online.",
    requiresProviderConfirmation: delivery.requiresProviderConfirmation,
  };
}

export async function getRehbarPostRateQuotes(env: RehbarPostEnv, input: RehbarPostTestInput) {
  const apiKey = env.REHBARPOST_API_KEY?.trim();
  if (!apiKey) throw new Error("Rehbar Post API key is not configured.");
  const origin = (env.REHBARPOST_ORIGIN_PIN || "111111").trim();
  if (!/^\d{6}$/.test(origin)) throw new Error("REHBARPOST_ORIGIN_PIN must be a six-digit pickup PIN.");
  const response = await apiRequest(apiKey, "/operations/shipment/external/forward/rates", {
    method: "POST",
    body: JSON.stringify({
      origin, destination: input.destination, weight: input.weight,
      orderValue: input.orderValue, paymentMode: input.paymentMode,
    }),
  });
  const mapped = mapRehbarPostResponse({ connected: true, origin, destination: input.destination, rates: response });
  const serviceability = evaluateRehbarPostServiceability(mapped.rates, input.paymentMode);
  return {
    origin, destination: input.destination, weight: input.weight, paymentMode: input.paymentMode,
    status: serviceability.status, message: serviceability.message,
    options: mapped.rates.map((rate, index) => {
      const service = serviceability.options[index];
      const payment = splitRehbarPostPayment(rate, input.paymentMode, input.orderValue);
      return {
        rateId: rate.rateId, courier: rate.courier, status: service.status, reasons: service.reasons,
        forwardCharge: rate.forwardCharge, codCharge: input.paymentMode === "cod" ? rate.codCharge : 0,
        deliveryChargeDueOnline: payment.deliveryChargeDueOnline,
        productAmountDueOnDelivery: payment.productAmountDueOnDelivery,
        paymentInstruction: payment.paymentInstruction,
        requiresProviderConfirmation: payment.requiresProviderConfirmation || service.weightConfirmationRequired,
      };
    }),
  };
}

export type RehbarCheckoutQuoteSelection = {
  parcel: number; parcelCount: number; destination: string; weight: number;
  paymentMode: RehbarPaymentMode; rateId: string; courier: string;
  deliveryChargeDueOnline: number;
};
export function validateRehbarCheckoutQuoteSelection(
  selection: RehbarCheckoutQuoteSelection,
  freshQuote: { destination: string; weight: number; paymentMode: RehbarPaymentMode;
    options: Array<{ rateId: string | null; courier: string | null; status: string; deliveryChargeDueOnline: number | null }> },
  expected: { destination: string; weight: number; paymentMode: RehbarPaymentMode },
) {
  if (selection.destination !== expected.destination || freshQuote.destination !== expected.destination)
    return { valid: false as const, reason: "The delivery PIN changed. Request a fresh courier quote." };
  if (selection.paymentMode !== expected.paymentMode || freshQuote.paymentMode !== expected.paymentMode)
    return { valid: false as const, reason: "The payment method changed. Select a courier quote for the current payment method." };
  if (!Number.isFinite(selection.weight) || Math.abs(selection.weight - expected.weight) > 0.001 ||
      Math.abs(freshQuote.weight - expected.weight) > 0.001)
    return { valid: false as const, reason: "The parcel weight changed. Request a fresh courier quote." };
  const option = freshQuote.options.find((candidate) => candidate.rateId === selection.rateId);
  if (!option || option.status !== "quote_available" || option.deliveryChargeDueOnline === null)
    return { valid: false as const, reason: "The selected courier is no longer serviceable or requires provider confirmation." };
  if (option.courier !== selection.courier || !Number.isFinite(selection.deliveryChargeDueOnline) ||
      Math.abs(option.deliveryChargeDueOnline - selection.deliveryChargeDueOnline) > 0.01)
    return { valid: false as const, reason: "The courier price or service has changed. Request a fresh quote." };
  return { valid: true as const, deliveryCharge: Number(option.deliveryChargeDueOnline.toFixed(2)), courier: option.courier, rateId: option.rateId };
}
async function apiRequest(apiKey: string, path: string, init: RequestInit = {}) {
  const response = await fetch(API_BASE + path, {
    ...init,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: {
      authorization: `Bearer ${apiKey}`,
      accept: "application/json",
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...init.headers,
    },
  });
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { message: "Provider returned a non-JSON response." };
  }
  if (!response.ok) {
    const message = body && typeof body === "object" && "message" in body && typeof body.message === "string"
      ? body.message
      : body && typeof body === "object" && "error" in body && typeof body.error === "string"
        ? body.error
        : `Rehbar Post returned HTTP ${response.status}.`;
    throw new Error(message.slice(0, 300));
  }
  return body;
}


export type RehbarTrackingEvent = {
 status: string | null;
 location: string | null;
 description: string | null;
 timestamp: string | null;
};
export type RehbarTrackingSnapshot = {
 status: string | null;
 events: RehbarTrackingEvent[];
};

/** Track an existing shipment by the documented AWB endpoint. */
export async function getRehbarPostShipmentTracking(env: RehbarPostEnv, awb: string) {
 const apiKey = env.REHBARPOST_API_KEY?.trim();
 if (!apiKey) throw new Error("Rehbar Post API key is not configured.");
 const safeAwb = awb.trim();
 if (!/^[A-Za-z0-9._-]{1,120}$/.test(safeAwb)) throw new Error("The shipment AWB is invalid.");
 return apiRequest(apiKey, "/operations/shipment/external/track/" + encodeURIComponent(safeAwb));
}

/** Download the provider's PDF label by AWB; reject non-PDF or oversized responses. */
export async function downloadRehbarPostShippingLabel(env: RehbarPostEnv, awb: string) {
 const apiKey = env.REHBARPOST_API_KEY?.trim();
 if (!apiKey) throw new Error("Rehbar Post API key is not configured.");
 const safeAwb = awb.trim();
 if (!/^[A-Za-z0-9._-]{1,120}$/.test(safeAwb)) throw new Error("The shipment AWB is invalid.");
 const response = await fetch(API_BASE + "/operations/shipment/external/label/" + encodeURIComponent(safeAwb), {
  method: "GET",
  signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  headers: { authorization: `Bearer ${apiKey}`, accept: "application/pdf" },
 });
 if (!response.ok) {
  const message = (await response.text()).slice(0, 300);
  throw new Error(message || `Rehbar Post label request failed (HTTP ${response.status}).`);
 }
 const buffer = await response.arrayBuffer();
 if (buffer.byteLength < 5 || buffer.byteLength > 15 * 1024 * 1024)
  throw new Error("The provider returned an invalid or oversized shipping label.");
 const bytes = new Uint8Array(buffer);
 if (String.fromCharCode(...bytes.slice(0, 5)) !== "%PDF-")
  throw new Error("Rehbar Post did not return a valid PDF label.");
 return { bytes, contentType: "application/pdf" as const };
}

/** Best-effort display mapping; the untouched provider response is retained as raw data. */
export function extractRehbarTrackingSnapshot(response: unknown): RehbarTrackingSnapshot {
 const statusKeys = new Set(["currentstatus","shipmentstatus","trackingstatus","status"]);
 const eventArrayKeys = new Set(["trackinghistory","history","events","scans","scanhistory","trackingevents","statushistory","shipmentupdates"]);
 const seen = new Set<object>();
 let status: string | null = null;
 const events: RehbarTrackingEvent[] = [];
 const text = (record: Record<string, unknown>, keys: string[]) => {
  for (const key of keys) {
   const value = record[key];
   if (typeof value === "string" && value.trim()) return value.trim().slice(0, 300);
   if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return null;
 };
 const visit = (value: unknown, depth: number) => {
  if (depth > 6 || value === null || typeof value !== "object" || seen.has(value as object)) return;
  seen.add(value as object);
  if (Array.isArray(value)) { for (const item of value.slice(0, 100)) visit(item, depth + 1); return; }
  const record = value as Record<string, unknown>;
  for (const [key, child] of Object.entries(record)) {
   const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
   if (!status && statusKeys.has(normalized) && typeof child === "string" && child.trim())
    status = child.trim().slice(0, 160);
   if (eventArrayKeys.has(normalized) && Array.isArray(child)) {
    for (const item of child.slice(0, 50)) {
     if (!item || typeof item !== "object" || Array.isArray(item)) continue;
     const event = item as Record<string, unknown>;
     const description = text(event, ["description","activity","remarks","message","detail"]);
     const eventStatus = text(event, ["shipmentStatus","trackingStatus","status","statusName","activity"]);
     const location = text(event, ["location","locationName","city","hub","scanLocation"]);
     const timestamp = text(event, ["timestamp","eventTime","dateTime","createdAt","date","time"]);
     if (eventStatus || description || location || timestamp) {
      events.push({ status: eventStatus, location, description, timestamp });
     }
    }
   }
   visit(child, depth + 1);
  }
 };
 visit(response, 0);
 const unique = new Set<string>();
 const deduped = events.filter(event => {
  const key = JSON.stringify(event);
  if (unique.has(key)) return false;
  unique.add(key);
  return true;
 }).slice(0, 50);
 return { status, events: deduped };
}

export function chooseCheapestRehbarPostOption(options:Array<{rateId:string|null;courier:string|null;status:string;deliveryChargeDueOnline:number|null;requiresProviderConfirmation?:boolean}>){
 return options.filter(o=>o.status==="quote_available"&&o.requiresProviderConfirmation!==true&&!!o.rateId&&!!o.courier&&typeof o.deliveryChargeDueOnline==="number"&&Number.isFinite(o.deliveryChargeDueOnline)&&o.deliveryChargeDueOnline>=0)
  .sort((a,b)=>Number(a.deliveryChargeDueOnline)-Number(b.deliveryChargeDueOnline)||String(a.courier).localeCompare(String(b.courier)))[0]??null;
}
export type RehbarShipmentBookingInput={
 externalOrderId:string;orderDate:string;buyerName:string;buyerPhone:string;buyerAddress:string;buyerLandmark:string;
 buyerPinCode:string;buyerCity:string;buyerState:string;paymentMode:RehbarPaymentMode;productAmount:number;
 products:Array<{productName:string;productQuantity:number;productPrice:number}>;
 packageWeight:number;packageWidth:number;packageHeight:number;packageLength:number;volumetricWeight:number;deadWeight:number;applicableWeight:number;rateId:string;
};
export type RehbarShipmentArtifacts = { awb: string | null; labelUrl: string | null; labelStatus: "available" | "not_returned" };

/** Extract only explicit shipment identifiers and HTTPS label links returned by Rehbar.
 * No undocumented label endpoint is called and no URL is synthesized.
 */
export function extractRehbarShipmentArtifacts(response: unknown): RehbarShipmentArtifacts {
 const awbKeys = new Set(["awb","awbnumber","awb_no","trackingnumber","tracking_number","waybill","waybillnumber"]);
 const labelKeys = new Set(["labelurl","label_url","shippinglabelurl","shipping_label_url","printlabelurl","print_label_url","pdfurl","pdf_url","documenturl","document_url"]);
 const seen = new Set<object>();
 let awb: string | null = null, labelUrl: string | null = null;
 const visit = (value: unknown, depth: number) => {
  if (depth > 5 || value === null || typeof value !== "object" || seen.has(value as object)) return;
  seen.add(value as object);
  if (Array.isArray(value)) { for (const item of value.slice(0, 30)) visit(item, depth + 1); return; }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
   const normalized = key.toLowerCase().replace(/[^a-z0-9_]/g, "");
   if (!awb && awbKeys.has(normalized) && typeof child === "string" && child.trim()) awb = child.trim().slice(0, 120);
   if (!labelUrl && labelKeys.has(normalized) && typeof child === "string" && child.trim()) {
    try { const parsed = new URL(child.trim()); if (parsed.protocol === "https:") labelUrl = parsed.toString(); } catch { /* ignore non-URL provider fields */ }
   }
   visit(child, depth + 1);
  }
 };
 visit(response, 0);
 return { awb, labelUrl, labelStatus: labelUrl ? "available" : "not_returned" };
}

export async function createRehbarPostOrderAndShipment(env:RehbarPostEnv,input:RehbarShipmentBookingInput){
 const apiKey=env.REHBARPOST_API_KEY?.trim();if(!apiKey)throw new Error("Rehbar Post API key is not configured.");
 const origin=(env.REHBARPOST_ORIGIN_PIN||"111111").trim();if(!/^\d{6}$/.test(origin))throw new Error("REHBARPOST_ORIGIN_PIN must be a six-digit pickup PIN.");
 if(!input.externalOrderId||input.externalOrderId.length>40||!/^\d{6}$/.test(input.buyerPinCode))throw new Error("The provider order reference or destination PIN is invalid.");
 if(!input.products.length||input.products.some(p=>!p.productName||!Number.isInteger(p.productQuantity)||p.productQuantity<1||!Number.isFinite(p.productPrice)||p.productPrice<0))throw new Error("The parcel product list is invalid.");
 if(!Number.isFinite(input.productAmount)||input.productAmount<0)throw new Error("The parcel product amount is invalid.");
 const warehouseResponse=await apiRequest(apiKey,"/operations/external/warehouse/bulk");
 const warehouses=mapRehbarPostResponse({connected:true,warehouses:warehouseResponse}).warehouses;
 const warehouse=warehouses.filter(w=>w.isActive!==false&&w.pinCode===origin).sort((a,b)=>Number(b.isDefault===true)-Number(a.isDefault===true))[0];
 if(!warehouse?.id)throw new Error("No active Rehbar Post pickup warehouse is configured for origin PIN "+origin+".");
 const orderPayload={
  orderId:input.externalOrderId,orderDate:input.orderDate.slice(0,10),buyerName:input.buyerName,buyerPhone:input.buyerPhone,
  buyerAddress:input.buyerAddress,buyerLandmark:input.buyerLandmark,buyerPinCode:input.buyerPinCode,buyerCity:input.buyerCity,
  type:"forward",buyerState:input.buyerState,buyerCountry:"India",paymentMode:input.paymentMode,
  // Delivery was paid on the website; Rehbar receives product value only.
  deliveryCharges:0,totalAmount:Number(input.productAmount.toFixed(2)),products:input.products,
  packageWeight:input.packageWeight,packageWidth:input.packageWidth,packageHeight:input.packageHeight,packageLength:input.packageLength,
  volumetricWeight:input.volumetricWeight,deadWeight:input.deadWeight,applicableWeight:input.applicableWeight,
  channel:"mannual",journey:"forward",pickup:warehouse.id,warehouse:warehouse.id,
 };
 const orderResponse=await apiRequest(apiKey,"/operations/order/external/",{method:"POST",body:JSON.stringify(orderPayload)});
 const shipmentResponse=await apiRequest(apiKey,"/operations/shipment/external/forward",{method:"POST",body:JSON.stringify({warehouseId:warehouse.id,orderId:input.externalOrderId,rateId:input.rateId})});
 const artifacts=extractRehbarShipmentArtifacts(shipmentResponse);
 return {externalOrderId:input.externalOrderId,warehouseId:warehouse.id,warehouseName:warehouse.name,rateId:input.rateId,orderResponse,shipmentResponse,awb:artifacts.awb,labelUrl:artifacts.labelUrl,labelStatus:artifacts.labelStatus,codAmountRequested:input.paymentMode==="cod"?Number(input.productAmount.toFixed(2)):0};
}

export async function testRehbarPostConnection(
  env: RehbarPostEnv,
  input: RehbarPostTestInput,
) {
  const apiKey = env.REHBARPOST_API_KEY?.trim();
  if (!apiKey) throw new Error("Rehbar Post API key is not configured. Add REHBARPOST_API_KEY as a Cloudflare Worker secret.");
  const origin = (env.REHBARPOST_ORIGIN_PIN || "111111").trim();
  if (!/^\d{6}$/.test(origin)) throw new Error("REHBARPOST_ORIGIN_PIN must be a six-digit pickup PIN.");
  const warehouses = await apiRequest(apiKey, "/operations/external/warehouse/bulk");
  const rates = await apiRequest(apiKey, "/operations/shipment/external/forward/rates", {
    method: "POST",
    body: JSON.stringify({
      origin,
      destination: input.destination,
      weight: input.weight,
      orderValue: input.orderValue,
      paymentMode: input.paymentMode,
    }),
  });
  const response = {
    connected: true,
    origin,
    destination: input.destination,
    warehouses,
    rates,
  };
  const mapping = mapRehbarPostResponse(response);
  return {
    ...response,
    mapping,
    serviceability: evaluateRehbarPostServiceability(mapping.rates, input.paymentMode),
  };
}
