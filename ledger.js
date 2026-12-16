export const PROVIDERS = ["InstaPay", "Telda", "Apple Pay", "Other"];
export const SOURCES = ["Cash", ...PROVIDERS];
export const CATEGORIES = ["General", "Food", "Transport", "Shopping", "Bills", "Health", "Salary", "Gift", "Other"];
export const WINDOW_MS = 5 * 60_000;
export const LEDGER_VERSION = 2;
const MAX_AMOUNT = 99_999_999_999;

export function newLedger() {
  return { version: LEDGER_VERSION, partitions: [{ id: "main", name: "Available", archived: false }], entries: [],
    queue: [], providers: [...PROVIDERS] };
}

export function normalizeDigits(value) {
  return value.replace(/[٠-٩۰-۹]/g, digit => String(digit.charCodeAt(0) & 15))
    .replace(/٫/g, ".").replace(/٬/g, ",").replace(/[\u200e\u200f\u061c]/g, "");
}

export function amountInPiastres(input, { allowZero = false } = {}) {
  const value = normalizeDigits(input.trim()).replace(/\s+/g, "");
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(value)) return null;
  const [whole, fraction = ""] = value.replace(/,/g, "").split(".");
  const amount = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  return Number.isInteger(amount) && amount >= (allowZero ? 0 : 1) && amount <= MAX_AMOUNT ? amount : null;
}

export function incomeShares(entry) {
  if (!entry.allocations?.length) return [{ partition: entry.partition, amount: entry.amount }];
  const remainder = entry.amount - entry.allocations.reduce((sum, share) => sum + share.amount, 0);
  return remainder ? [...entry.allocations, { partition: "main", amount: remainder }] : entry.allocations;
}

export function budgetStatus(balance, thresholds) {
  if (!thresholds) return null;
  if (balance < thresholds.low) return "low";
  return balance < thresholds.comfortable ? "okay" : "free";
}

export function balances(ledger) {
  const result = new Map(ledger.partitions.map(({ id }) => [id, 0]));
  for (const entry of ledger.entries) {
    if (entry.direction === "in") {
      for (const share of incomeShares(entry)) {
        result.set(share.partition, result.get(share.partition) + share.amount);
      }
      continue;
    }
    result.set(entry.partition, result.get(entry.partition) - entry.amount);
    if (entry.direction === "transfer") {
      result.set(entry.destination, result.get(entry.destination) + entry.amount);
    }
  }
  return result;
}

export function addEntry(ledger, entry) {
  if (entry.direction === "transfer" && balances(ledger).get(entry.partition) < entry.amount) {
    throw new Error("The source partition doesn’t have enough money for this transfer.");
  }
  ledger.entries.push(entry);
}

export function assertLedger(ledger) {
  const valid = (value, message = "This vault uses an invalid or unsupported data format.") => {
    if (!value) throw new Error(message);
  };
  const array = (list, check) => Array.isArray(list) && list.every(check);
  const str = (value, max) => typeof value === "string" && value.length <= max;
  const id = value => str(value, 80) && value.length > 0;
  const amount = value => Number.isSafeInteger(value) && value > 0 && value <= MAX_AMOUNT;
  const date = value => str(value, 24) && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value));
  const unique = values => new Set(values).size === values.length;
  const nonNegative = value => value === 0 || amount(value);
  const thresholds = value => value && nonNegative(value.low) && amount(value.comfortable) && value.low < value.comfortable;
  valid(ledger?.version === 1 || ledger?.version === LEDGER_VERSION);
  valid(array(ledger.partitions, p => p && id(p.id) && str(p.name, 40) && p.name.trim() && typeof p.archived === "boolean"
    && (p.target === undefined || amount(p.target))
    && (p.thresholds === undefined || thresholds(p.thresholds))));
  const partitionIds = ledger.partitions.map(p => p.id);
  valid(unique(partitionIds) && ledger.partitions.some(p => p.id === "main" && !p.archived));
  const checkAllocations = entry => entry.direction === "in" && entry.partition === "main"
    && array(entry.allocations, share => share && share.partition !== "main"
      && partitionIds.includes(share.partition) && amount(share.amount))
    && unique(entry.allocations.map(share => share.partition))
    && entry.allocations.reduce((remaining, share) => remaining - share.amount, entry.amount) >= 0;
  const checkMessage = m => m && str(m.raw, 3000) && m.raw.trim() && date(m.date) && PROVIDERS.includes(m.source)
    && (m.amount === null || amount(m.amount)) && [null, "in", "out"].includes(m.direction)
    && (m.foreign === undefined || typeof m.foreign === "boolean")
    && str(m.reference, 60);
  valid(array(ledger.entries, e => e && id(e.id) && date(e.date) && amount(e.amount)
    && partitionIds.includes(e.partition) && str(e.note, 200) && CATEGORIES.includes(e.category)
    && (e.direction === "transfer"
      ? e.source === "Transfer" && e.partition !== e.destination && partitionIds.includes(e.destination)
      : ["in", "out"].includes(e.direction) && SOURCES.includes(e.source))
    && (e.evidence === undefined || array(e.evidence, checkMessage))
    && (e.allocations === undefined || checkAllocations(e))));
  valid(array(ledger.queue, q => q && id(q.id) && array(q.messages, checkMessage) && q.messages.length > 0));
  valid(unique(ledger.entries.map(e => e.id)) && unique(ledger.queue.map(q => q.id)));
  valid(array(ledger.providers, source => PROVIDERS.includes(source)) && unique(ledger.providers));
  const totals = balances(ledger);
  valid([...totals.values()].every(Number.isSafeInteger)
    && Number.isSafeInteger([...totals.values()].reduce((total, value) => total + value, 0)));
  valid(ledger.partitions.every(p => !p.archived || totals.get(p.id) === 0),
    "This change would leave money in a deleted partition.");
  return ledger;
}

export function parseMessage(raw, selectedSource, fallbackDate) {
  const text = normalizeDigits(raw);
  const currency = "(?:EGP|L\\.?E\\.?|ج\\s*\\.?\\s*م\\.?|جنيه(?:ًا|ا)?(?:\\s*مصريًا?)?)";
  const number = "([0-9]+(?:,[0-9]{3})*(?:\\.[0-9]{1,2})?)(?![0-9]|[.,][0-9])";
  const matcher = new RegExp(currency + "\\s*" + number + "|(?:^|[^0-9.,])" + number + "\\s*" + currency, "gi");
  const amounts = [...text.matchAll(matcher)].map(match => amountInPiastres(match[1] ?? match[2]));
  const uniqueAmounts = [...new Set(amounts.filter(Boolean))];
  const incoming = /\b(?:received|credited|incoming|deposit(?:ed)?|refunded)\b|استلم|وارد|إيداع|ايداع|إضافة|اضافة|تم رد|تم استقبال/i.test(text);
  const outgoing = /\b(?:sent|debited|outgoing|spent|paid|purchase|charged|withdr(?:awn|awal))\b|خصم|سحب|مدفوع|دفعت|أرسلت|ارسلت|صادر|إلى حساب/i.test(text);
  const detected = /insta\s*pay|انستا\s*باي|إنستا\s*باي/i.test(text) ? "InstaPay"
    : /\btelda\b|تيلدا/i.test(text) ? "Telda" : /apple\s*pay|أبل\s*باي|ابل\s*باي/i.test(text) ? "Apple Pay" : "Other";
  const timestamp = text.match(/\b\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})?/i)?.[0];
  const parsedDate = timestamp && Date.parse(timestamp.replace(" ", "T"));
  const reference = text.match(/(?:\bref(?:erence)?\b|\btransaction\s+id\b|الرقم المرجعي)\s*[:#]?\s*([A-Z0-9-]{4,60})(?![A-Z0-9-])/i)?.[1] ?? "";
  const foreign = /\b(?:USD|EUR|GBP|SAR|AED)\b|[$€£]/i.test(text);
  return {
    raw, source: selectedSource === "auto" ? detected : selectedSource,
    date: Number.isFinite(parsedDate) ? new Date(parsedDate).toISOString() : fallbackDate,
    amount: !foreign && uniqueAmounts.length === 1 ? uniqueAmounts[0] : null,
    direction: incoming === outgoing ? null : incoming ? "in" : "out",
    reference: reference.toUpperCase(), foreign
  };
}

export function matchesPayment(first, second) {
  if (Math.abs(Date.parse(first.date) - Date.parse(second.date)) > WINDOW_MS) return false;
  if (first.reference && second.reference && first.source === second.source && first.reference !== second.reference) return false;
  if (first.foreign || second.foreign) return false;
  return first.amount !== null && first.amount === second.amount &&
    first.direction !== null && first.direction === second.direction;
}

export function queuePayment(ledger, message, id) {
  const matches = ledger.queue.filter(item => item.messages.every(earlier => matchesPayment(earlier, message)));
  // A single candidate is grouped for review. Multiple candidates stay separate.
  if (matches.length === 1) {
    matches[0].messages.push(message);
    return matches[0].id;
  }
  ledger.queue.push({ id, messages: [message] });
  return id;
}

export function paymentCandidates(ledger, item, edited) {
  return ledger.entries.filter(entry => PROVIDERS.includes(entry.source)
    && (matchesPayment(entry, edited) || item.messages.some(message =>
      matchesPayment(entry, message) || (entry.evidence ?? []).some(previous => matchesPayment(previous, message)))));
}
