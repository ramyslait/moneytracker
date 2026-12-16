import {
  PROVIDERS, SOURCES, CATEGORIES, newLedger, amountInPiastres, balances, addEntry, assertLedger,
  parseMessage, queuePayment, paymentCandidates, incomeShares, budgetStatus, LEDGER_VERSION
} from "./ledger.js?v=2";
import { openDatabase, readVault, saveVault, makeKey, encrypt, decrypt, maxBackupSize } from "./vault.js?v=2";

const gate = document.querySelector("#gate");
const gateTitle = document.querySelector("#gate-title");
const gateDescription = document.querySelector("#gate-description");
const gateForm = document.querySelector("#gate-form");
const shell = document.querySelector("#shell");
const main = document.querySelector("#main");
const nav = document.querySelector("#navigation");
const dialog = document.querySelector("#dialog");
const toast = document.querySelector("#toast");
const moneyFormat = new Intl.NumberFormat("en-EG", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dateFormat = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium" });
const dateTimeFormat = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short" });
const monthFormat = new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric" });
const percentFormat = new Intl.NumberFormat("en-EG", { maximumFractionDigits: 1 });
const pages = [
  ["home", "Overview"], ["transactions", "Transactions"], ["partitions", "Partitions"],
  ["review", "Review"], ["settings", "Settings"]
];
const palette = ["#d7ea88", "#9bd5b4", "#f7c981", "#a7c5ef", "#d2b9ea", "#f4a998"];
const escape = value => String(value ?? "").replace(/[&<>"']/g, char =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
const uid = () => crypto.randomUUID();
const digits = value => moneyFormat.format(value / 100);
const money = value => `EGP ${digits(value)}`;
const inputAmount = value => value == null ? "" : (value / 100).toFixed(2);
const localDateTime = (date = new Date()) => {
  const local = new Date(date.valueOf() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
};
const today = () => localDateTime().slice(0, 10);
const formError = (form, message = "") => {
  const output = form.querySelector(".form-error");
  if (output) output.textContent = message;
};
const nameOf = id => ledger.partitions.find(p => p.id === id)?.name ?? "";
let db;
let envelope;
let ledger;
let access;
let page = "home";
let ready = false;
let offlineError = false;
let busy = false;
let toastTimer;
let idleTimer;
let idleSince = 0;
let hiddenSince = null;
let filters = {};
let submitDialog;
let returnFocus;

function notify(message) {
  clearTimeout(toastTimer);
  toast.textContent = message;
  toastTimer = setTimeout(() => { toast.textContent = ""; }, 3800);
}

function icon(name) {
  return `<span class="icon icon-${name}" aria-hidden="true"></span>`;
}

function action(label, command, style = "secondary", id = "", graphic = "") {
  return `<button type="button" class="button ${style}" data-action="${command}" ${id ? `data-id="${escape(id)}"` : ""}>${graphic ? icon(graphic) : ""}${label}</button>`;
}

function options(values, selected = "") {
  return values.map(value => {
    const [key, label] = Array.isArray(value) ? value : [value, value];
    return `<option value="${escape(key)}" ${key === selected ? "selected" : ""}>${escape(label)}</option>`;
  }).join("");
}

function partitionOptions(selected = "main", visible = null) {
  return options(ledger.partitions.filter(p => !p.archived || p.id === visible).map(p => [p.id, p.name]), selected);
}

function shellView() {
  gate.hidden = true;
  shell.hidden = false;
  render();
  touch();
}

async function lock() {
  if (!ledger) return;
  clearTimeout(idleTimer);
  if (dialog.open) dialog.close();
  dialog.replaceChildren();
  returnFocus = null;
  shell.hidden = true;
  main.replaceChildren();
  nav.replaceChildren();
  toast.textContent = "";
  ledger = null;
  access = null;
  page = "home";
  filters = {};
  showGate();
}

function touch() {
  if (!ledger) return;
  idleSince = Date.now();
  clearTimeout(idleTimer);
  idleTimer = setTimeout(lock, 5 * 60_000);
}

function showGate(restoring = false) {
  gate.hidden = false;
  shell.hidden = true;
  const setup = !envelope;
  gateTitle.textContent = restoring ? "Restore a backup" : setup ? "Set up your private tracker" : "Unlock your tracker";
  gateDescription.textContent = restoring ? "Choose an encrypted MoneyTracker file and enter its password."
    : setup ? "Choose a password to encrypt your data on this device. You’ll need it to unlock the app and open backups."
      : "Enter your password to open your local vault.";
  gateForm.hidden = false;
  gateForm.innerHTML = `
    ${restoring ? '<label>Backup file<input name="backup" type="file" accept=".moneytracker,application/json" required></label>' : ""}
    <label>${restoring ? "Backup password" : "App password"}<input name="password" type="password" maxlength="256" required
      ${setup && !restoring ? 'minlength="10" autocomplete="new-password"' : 'autocomplete="current-password"'}></label>
    ${setup && !restoring ? '<label>Confirm password<input name="confirmation" type="password" minlength="10" maxlength="256" autocomplete="new-password" required></label><p class="field-note">Use at least 10 characters.</p>' : ""}
    <p class="form-error" role="alert"></p>
    <button class="button primary" type="submit">${restoring ? "Restore vault" : setup ? "Create vault" : "Unlock"}</button>
    ${setup ? action(restoring ? "Back to setup" : "Restore an encrypted backup", restoring ? "gate-setup" : "gate-restore", "quiet") : ""}
  `;
  gateForm.onsubmit = event => {
    event.preventDefault();
    runForm(gateForm, async data => {
      const password = data.get("password");
      const current = await readVault(db);
      if (current?.iv !== envelope?.iv) {
        envelope = current;
        showGate();
        throw new Error("The vault changed in another window. Please try again.");
      }
      let opened;
      if (restoring) {
        const backup = await readBackup(data.get("backup"));
        opened = await decrypt(backup, password);
        assertLedger(opened.ledger);
        const restored = await encrypt(opened.ledger, opened.access);
        await saveVault(db, restored, undefined);
        envelope = restored;
      } else if (setup) {
        if (password !== data.get("confirmation")) throw new Error("The passwords don’t match.");
        opened = { ledger: newLedger(), access: await makeKey(password) };
        const created = await encrypt(opened.ledger, opened.access);
        await saveVault(db, created, undefined);
        envelope = created;
      } else {
        opened = await decrypt(envelope, password);
        assertLedger(opened.ledger);
      }
      gateForm.replaceChildren();
      ledger = opened.ledger;
      access = opened.access;
      shellView();
    });
  };
}

async function runForm(form, callback) {
  if (busy) return;
  busy = true;
  const data = new FormData(form);
  const buttons = [...form.querySelectorAll("button:not(:disabled)")];
  buttons.forEach(button => { button.disabled = true; });
  formError(form);
  try {
    await callback(data);
  } catch (error) {
    if (form.isConnected) formError(form, error.message);
  } finally {
    buttons.forEach(button => { button.disabled = false; });
    busy = false;
  }
}

async function commit(change, newAccess = access) {
  if (!ledger || !access) throw new Error("Unlock the vault to continue.");
  const session = access;
  const expectedIv = envelope.iv;
  const draft = structuredClone(ledger);
  change(draft);
  draft.version = LEDGER_VERSION;
  assertLedger(draft);
  const sealed = await encrypt(draft, newAccess);
  if (access !== session) throw new Error("The vault locked before this change could be saved.");
  await saveVault(db, sealed, expectedIv);
  envelope = sealed;
  if (access === session) {
    access = newAccess;
    ledger = draft;
    render();
  }
}

async function readBackup(file) {
  if (!file?.size || file.size > maxBackupSize) throw new Error("Choose an encrypted backup under 30 MB.");
  try {
    return JSON.parse(await file.text());
  } catch {
    throw new Error("Choose a valid MoneyTracker backup.");
  }
}

function heading(title, subtitle, controls = "") {
  return `<header class="page-heading"><div><h1>${title}</h1>${subtitle ? `<p class="muted">${subtitle}</p>` : ""}</div>
    ${controls ? `<div class="heading-actions">${controls}</div>` : ""}</header>`;
}

function empty(title, body, graphic) {
  return `<div class="empty"><span class="empty-icon">${icon(graphic)}</span><strong>${title}</strong><p>${body}</p></div>`;
}

function sortedEntries() {
  return [...ledger.entries].reverse().sort((first, second) => second.date.localeCompare(first.date));
}

function moneyActions() {
  return action("Add money", "add-money", "primary", "", "plus")
    + action("Spend money", "spend-money", "secondary", "", "out");
}

function entryRows(entries) {
  return `<ul class="entry-list">${entries.map(entry => {
    const { direction, source, amount, note, category, partition, destination, date } = entry;
    const transfer = direction === "transfer";
    const title = note || (transfer ? "Partition transfer" : category === "General"
      ? (direction === "in" ? `${source} received` : `${source} spent`) : category);
    const route = transfer ? `${nameOf(partition)} → ${nameOf(destination)}`
      : direction === "in" ? incomeShares(entry).map(share => nameOf(share.partition)).join(" + ") : nameOf(partition);
    const details = transfer ? route : `${source} · ${route}${note && category !== "General" ? ` · ${category}` : ""}`;
    const amountLabel = transfer ? money(amount) : `${direction === "in" ? "+" : "−"}${money(amount)}`;
    return `<li><button type="button" class="entry" data-action="edit-entry" data-id="${escape(entry.id)}">
      <span class="entry-icon ${direction}">${icon(direction)}</span><span class="entry-text"><strong>${escape(title)}</strong>
      <small>${escape(details)} · ${dateFormat.format(new Date(date))}</small></span>
      <strong class="entry-amount ${direction}">${amountLabel}</strong></button></li>`;
  }).join("")}</ul>`;
}

function partitionProgress(partition, balance) {
  if (!partition.target) return "";
  const progress = Math.max(0, balance) / partition.target * 100;
  const percent = Math.floor(progress * 10) / 10;
  return `<small class="goal-summary">${percentFormat.format(percent)}% saved · Target ${money(partition.target)}</small>
    <span class="goal-track" aria-hidden="true"><span style="width:${Math.min(progress, 100)}%"></span></span>`;
}

function partitionRows(partitions, totals, full = false) {
  const active = ledger.partitions.filter(p => !p.archived);
  const labels = { low: "Low on budget", okay: "You’re okay", free: "Free to spend" };
  return `<ul class="partition-list">${partitions.map((p, index) => {
    const balance = totals.get(p.id);
    const status = budgetStatus(balance, p.thresholds);
    return `
    <li class="partition-row">
      <button type="button" class="partition-link" data-action="edit-partition" data-id="${escape(p.id)}">
        <span class="swatch" style="--swatch:${palette[index % palette.length]}"></span>
        <span class="partition-name">
          <strong class="${status ? `budget-${status}` : ""}">${escape(p.name)}</strong>
          ${status ? `<small class="budget-status budget-${status}">${labels[status]}</small>`
            : p.id === "main" ? "<small>Default partition</small>" : ""}
          ${partitionProgress(p, balance)}
        </span>
        <strong class="partition-amount">${money(balance)}</strong>
      </button>
      ${full ? `<div class="reorder">
        <button class="icon-button" type="button" aria-label="Move ${escape(p.name)} up" data-action="up" data-id="${escape(p.id)}" ${index === 0 ? "disabled" : ""}>↑</button>
        <button class="icon-button" type="button" aria-label="Move ${escape(p.name)} down" data-action="down" data-id="${escape(p.id)}" ${index === active.length - 1 ? "disabled" : ""}>↓</button>
      </div>` : ""}
    </li>`;
  }).join("")}</ul>`;
}

function dashboard() {
  const totals = balances(ledger);
  const active = ledger.partitions.filter(p => !p.archived);
  const total = [...totals.values()].reduce((sum, value) => sum + value, 0);
  const month = today().slice(0, 7);
  const current = ledger.entries.filter(entry => localDateTime(new Date(entry.date)).startsWith(month));
  const incoming = current.reduce((sum, entry) => sum + (entry.direction === "in" ? entry.amount : 0), 0);
  const outgoing = current.reduce((sum, entry) => sum + (entry.direction === "out" ? entry.amount : 0), 0);
  const activity = sortedEntries().slice(0, 5);
  const positive = active.reduce((sum, partition) => sum + Math.max(totals.get(partition.id), 0), 0);
  return `${heading("Overview", monthFormat.format(new Date()), moneyActions())}
    <div class="overview-grid">
      <section class="balance-card" aria-labelledby="total-heading">
        <div class="balance-top"><h2 id="total-heading">Total balance</h2><span class="currency">EGP</span></div>
        <div class="balance-value">${digits(total)}</div>
        <div class="balance-bar" aria-hidden="true">${positive ? active.map((p, index) => {
          const value = totals.get(p.id);
          return value > 0 ? `<span style="flex-grow:${value / positive};background:${palette[index % palette.length]}"></span>` : "";
        }).join("") : ""}</div>
        <div class="balance-stats">
          <div><span>${icon("in")} In this month</span><strong>${digits(incoming)}</strong></div>
          <div><span>${icon("out")} Out this month</span><strong>${digits(outgoing)}</strong></div>
        </div>
      </section>
      <section class="panel savings-panel">
        <div class="panel-heading"><h2>Partitions</h2>${action("Manage", "page", "quiet", "partitions")}</div>
        ${partitionRows(active.slice(0, 4), totals)}
        <div class="panel-footer">${action("Transfer", "transfer", "secondary", "", "transfer")}</div>
      </section>
    </div>
    ${ledger.queue.length ? `<div class="review-callout"><span>${ledger.queue.length} payment ${ledger.queue.length === 1 ? "item needs" : "items need"} review</span>${action("Open review", "page", "quiet", "review")}</div>` : ""}
    <section class="panel activity-panel"><div class="panel-heading"><h2>Recent activity</h2>${action("View all", "page", "quiet", "transactions")}</div>
      ${activity.length ? entryRows(activity) : empty("No transactions yet", "Add money, record spending, or paste a payment message.", "transactions")}
      ${!activity.length ? `<div class="empty-actions">${action("Paste payment", "paste", "secondary", "", "review")}</div>` : ""}
    </section>`;
}

function transactions() {
  const entries = sortedEntries().filter(entry => {
    const date = localDateTime(new Date(entry.date)).slice(0, 10);
    return (!filters.source || filters.source === entry.source)
      && (!filters.direction || filters.direction === entry.direction)
      && (!filters.from || date >= filters.from) && (!filters.to || date <= filters.to);
  });
  return `${heading("Transactions", "Cash, reviewed payments, and partition transfers.",
    moneyActions() + action("Paste payment", "paste"))}
    <section class="panel">
      <form id="filters" class="filters" aria-label="Filter transactions">
        <label>Source<select name="source">${options([["", "All sources"], ...SOURCES, "Transfer"], filters.source ?? "")}</select></label>
        <label>Direction<select name="direction">${options([["", "All directions"], ["in", "Money in"], ["out", "Money out"], ["transfer", "Transfers"]], filters.direction ?? "")}</select></label>
        <label>From<input name="from" type="date" value="${escape(filters.from ?? "")}"></label>
        <label>Through<input name="to" type="date" value="${escape(filters.to ?? "")}"></label>
        ${action("Clear", "clear-filters", "quiet")}
      </form>
      ${entries.length ? entryRows(entries) : empty("No matching transactions", "Transactions will appear here when they match your filters.", "transactions")}
    </section>`;
}

function partitions() {
  return `${heading("Partitions", "Set money aside for the things you’re saving for.",
    action("Transfer", "transfer", "secondary", "", "transfer") + action("New partition", "new-partition", "primary", "", "plus"))}
    <section class="panel">${partitionRows(ledger.partitions.filter(p => !p.archived), balances(ledger), true)}</section>`;
}

function review() {
  return `${heading("Payment review", "Paste a payment message, then check the details before it affects your balance.", action("Paste payment", "paste", "primary", "", "plus"))}
    <section class="panel">${ledger.queue.length ? `<ul class="entry-list">${[...ledger.queue].reverse().map(item => {
      const first = item.messages[0];
      const title = first.amount && first.direction ? (first.direction === "in" ? "Money in" : "Money out") : "Details to check";
      const matches = paymentCandidates(ledger, item, first).length;
      return `<li><button class="entry" type="button" data-action="review-item" data-id="${escape(item.id)}">
        <span class="entry-icon pending">${icon("review")}</span><span class="entry-text"><strong>${title}</strong>
        <small>${escape(first.source)} · ${item.messages.length} ${item.messages.length === 1 ? "message" : "messages"}${matches ? " · Possible duplicate" : ""}</small></span>
        <strong class="entry-amount">${first.amount ? money(first.amount) : ""}</strong></button></li>`;
    }).join("")}</ul>` : empty("Review queue is empty", "Pasted payment messages wait here for confirmation.", "review")}</section>`;
}

function settings() {
  return `${heading("Settings", "Manage your password, payment sources, and backups.")}
    <section class="panel settings-panel">
      <h2>Vault</h2><p class="muted">Locks after 5 minutes of inactivity or after a minute in the background.</p>
      <div class="heading-actions">${action("Lock app", "lock", "primary")}${action("Change password", "password")}</div>
      <p id="offline-status" class="field-note">${offlineStatus()}</p>
    </section>
    <section class="panel settings-panel">
      <h2>Payment sources</h2><p class="muted">Choose which pasted payment messages to accept.</p>
      <form id="sources-form"><div class="source-options">${PROVIDERS.map(source => `<label class="check-label"><input type="checkbox" name="provider"
        value="${escape(source)}" ${ledger.providers.includes(source) ? "checked" : ""}>${escape(source)}</label>`).join("")}</div>
        <p class="form-error" role="alert"></p><button class="button secondary" type="submit">Save sources</button></form>
    </section>
    <section class="panel settings-panel">
      <h2>Encrypted backup</h2><p class="muted">Save a copy to Files. Restoring a backup replaces this vault. Keep the password that was in use when you exported it.</p>
      <div class="heading-actions">${action("Export backup", "backup", "primary")}${action("Restore backup", "restore")}</div>
    </section>`;
}

const views = { home: dashboard, transactions, partitions, review, settings };
function render() {
  if (!ledger) return;
  nav.innerHTML = pages.map(([id, label]) => `<button class="nav-item" data-action="page" data-id="${id}"
    ${id === page ? 'aria-current="page"' : ""}>${icon(id)}<span>${label}</span>
    ${id === "review" && ledger.queue.length ? `<span class="nav-count" aria-label="${ledger.queue.length} pending">${ledger.queue.length}</span>` : ""}</button>`).join("");
  main.innerHTML = views[page]();
  const sources = document.querySelector("#sources-form");
  if (sources) sources.onsubmit = event => {
    event.preventDefault();
    runForm(sources, async data => {
      await commit(draft => { draft.providers = data.getAll("provider"); });
      if (ledger) notify("Payment sources saved");
    });
  };
  const filterForm = document.querySelector("#filters");
  if (filterForm) filterForm.onchange = event => {
    const field = event.target.name;
    filters = Object.fromEntries(new FormData(filterForm));
    render();
    document.querySelector(`#filters [name="${field}"]`)?.focus({ preventScroll: true });
  };
}

function openDialog(title, markup, button, callback, { danger = false, after = "" } = {}) {
  if (!dialog.open) returnFocus = document.activeElement;
  dialog.innerHTML = `<div class="dialog-heading"><h2 id="dialog-title">${title}</h2>
    <button type="button" class="icon-button close-button" data-action="close" aria-label="Close">×</button></div>
    <form id="dialog-form">${markup}<p class="form-error" role="alert"></p>
      <div class="dialog-actions">${after}<button class="button ${danger ? "danger" : "primary"}" type="submit" value="save">${button}</button></div>
    </form>`;
  submitDialog = callback;
  if (!dialog.open) dialog.showModal();
  else dialog.querySelector("input, select, textarea, button").focus();
  const form = dialog.querySelector("form");
  form.onsubmit = event => {
    event.preventDefault();
    runForm(form, data => submitDialog(data, event.submitter?.value, form));
  };
  form.addEventListener("input", () => formError(form));
  return form;
}

dialog.addEventListener("close", () => {
  if (dialog.open) return;
  submitDialog = null;
  dialog.replaceChildren();
  if (ledger) (returnFocus?.isConnected ? returnFocus : main).focus({ preventScroll: true });
  returnFocus = null;
});
dialog.addEventListener("cancel", event => {
  if (busy) event.preventDefault();
});

function go(next) {
  page = next;
  render();
  window.scrollTo(0, 0);
  main.focus({ preventScroll: true });
}

function done(message) {
  if (!ledger) return;
  if (dialog.open) dialog.close();
  notify(message);
}

function amountField(value, label = "Amount in EGP", name = "amount", { required = true } = {}) {
  return `<label>${label}<input type="text" name="${name}" inputmode="decimal" placeholder="0.00"
    maxlength="20" value="${inputAmount(value)}" ${required ? "required" : ""}></label>`;
}

function partitionField(entry = {}) {
  return `<label data-single-partition>Partition<select name="partition" required>${partitionOptions(entry.partition, entry.partition)}</select></label>`;
}

function allocationRow(share = {}) {
  const destinations = ledger.partitions
    .filter(p => p.id !== "main" && (!p.archived || p.id === share.partition))
    .map(p => [p.id, p.name]);
  return `<div class="allocation-row">
    <label>Partition<select name="allocation-partition">${options([["", "Choose partition"], ...destinations], share.partition)}</select></label>
    ${amountField(share.amount, "Amount", "allocation-amount", { required: false })}
    <button type="button" class="icon-button" data-remove-allocation aria-label="Remove allocation">×</button>
  </div>`;
}

function routingFields(entry = {}) {
  const split = Boolean(entry.allocations?.length);
  const canSplit = split || ledger.partitions.some(p => p.id !== "main" && !p.archived);
  return `${partitionField(entry)}
    ${canSplit ? `<div data-income-routing hidden>
      <label class="check-label"><input name="split-income" type="checkbox" ${split ? "checked" : ""}>Split across partitions</label>
      <fieldset class="allocation-box" aria-label="Income allocations" disabled hidden>
        <div class="allocation-rows">${(entry.allocations ?? []).map(allocationRow).join("")}</div>
        <button type="button" class="button secondary" data-add-allocation>${icon("plus")}Add partition</button>
        <div class="allocation-remainder" aria-live="polite" aria-atomic="true"></div>
      </fieldset>
    </div>` : ""}`;
}

function enteredAllocations(data) {
  const amounts = data.getAll("allocation-amount");
  return data.getAll("allocation-partition").map((partition, index) => {
    const input = amounts[index].trim();
    return { partition, input, amount: amountInPiastres(input) };
  }).filter(share => share.partition || share.input);
}

function readAllocations(data, total) {
  const allocations = enteredAllocations(data);
  if (allocations.some(share => !share.partition || !share.amount)) {
    throw new Error("Choose a partition and enter a positive amount for each allocation.");
  }
  if (new Set(allocations.map(share => share.partition)).size !== allocations.length) {
    throw new Error("Choose each partition only once.");
  }
  if (allocations.reduce((sum, share) => sum + share.amount, 0) > total) {
    throw new Error("Your allocations are higher than the total. Reduce one before saving.");
  }
  return allocations.map(({ partition, amount }) => ({ partition, amount }));
}

function wireRouting(form, initialDirection) {
  const routing = form.querySelector("[data-income-routing]");
  if (!routing) return;
  const toggle = form.elements.namedItem("split-income");
  const single = form.querySelector("[data-single-partition]");
  const fieldset = routing.querySelector("fieldset");
  const rows = routing.querySelector(".allocation-rows");
  const add = routing.querySelector("[data-add-allocation]");
  const remainder = routing.querySelector(".allocation-remainder");
  const selectable = new Set(ledger.partitions.filter(p => p.id !== "main" && !p.archived).map(p => p.id));
  if (!selectable.size) add.hidden = true;

  function appendRow() {
    rows.insertAdjacentHTML("beforeend", allocationRow());
    return rows.lastElementChild.querySelector("select");
  }

  function update() {
    const direction = form.elements.namedItem("direction")?.value ?? initialDirection;
    const split = direction === "in" && toggle.checked;
    routing.hidden = direction !== "in";
    toggle.disabled = routing.hidden;
    single.hidden = split;
    single.querySelector("select").disabled = split;
    fieldset.hidden = fieldset.disabled = !split;
    if (!split) return;
    if (!rows.children.length && selectable.size) appendRow();
    const activeRows = [...rows.querySelectorAll("select")].filter(select => !select.value || selectable.has(select.value));
    add.disabled = activeRows.length >= selectable.size;
    const data = new FormData(form);
    const total = amountInPiastres(data.get("amount"));
    const allocations = enteredAllocations(data);
    const left = total - allocations.reduce((sum, share) => sum + (share.amount ?? 0), 0);
    const over = Boolean(total && left < 0);
    remainder.classList.toggle("over-allocated", over);
    if (!total) remainder.textContent = "Enter the total to see what’s left.";
    else if (allocations.some(share => share.input && !share.amount)) remainder.textContent = "Check the allocation amounts to see what’s left.";
    else if (over) remainder.textContent = `${money(-left)} over the total`;
    else remainder.textContent = `${money(left)} remaining for ${nameOf("main")}`;
  }

  add.addEventListener("click", () => {
    appendRow().focus();
    update();
  });
  rows.addEventListener("click", event => {
    const remove = event.target.closest("[data-remove-allocation]");
    if (!remove) return;
    remove.closest(".allocation-row").remove();
    update();
    (rows.querySelector("select") ?? toggle).focus();
  });
  form.addEventListener("input", event => {
    if (["amount", "allocation-amount"].includes(event.target.name)) update();
  });
  form.addEventListener("change", event => {
    if (["split-income", "direction", "allocation-partition"].includes(event.target.name)) update();
  });
  update();
}

function entryFields(entry) {
  return `<div class="form-grid">${amountField(entry.amount)}
    <label>Direction<select name="direction" required>${options([["", "Choose direction"], ["out", "Money out"], ["in", "Money in"]], entry.direction ?? "")}</select></label>
    <label>Category<select name="category">${options(CATEGORIES, entry.category ?? "General")}</select></label>
  </div>${routingFields(entry)}`;
}

function dateField(date) {
  return `<label>Date and time<input name="date" type="datetime-local" value="${localDateTime(date ? new Date(date) : new Date())}" required></label>`;
}

function noteField(value) {
  return `<label>Note <span class="muted">(optional)</span><input name="note" maxlength="200" value="${escape(value)}"></label>`;
}

function parseDate(value) {
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) throw new Error("Choose a valid date and time.");
  return date.toISOString();
}

function entryFrom(data, props = {}) {
  const amount = amountInPiastres(data.get("amount"));
  if (!amount) throw new Error("Enter a positive amount with up to two decimal places.");
  const dateInput = data.get("date");
  const date = !dateInput || (props.date && localDateTime(new Date(props.date)) === dateInput)
    ? props.date ?? new Date().toISOString() : parseDate(dateInput);
  const direction = data.get("direction") ?? props.direction ?? "transfer";
  const split = direction === "in" && data.has("split-income");
  const allocations = split ? readAllocations(data, amount) : [];
  const entry = { ...props, id: props.id ?? uid(), amount, date,
    partition: split ? "main" : data.get("partition"), direction, category: data.get("category") ?? "General",
    note: (data.get("note") ?? "").trim(), source: data.get("source") ?? props.source ?? "Cash" };
  delete entry.allocations;
  if (allocations.length) entry.allocations = allocations;
  return entry;
}

function replaceEntry(draft, oldEntry, entry) {
  if (!oldEntry) {
    addEntry(draft, entry);
    return;
  }
  const index = draft.entries.findIndex(item => item.id === oldEntry.id);
  // Moving or enlarging a transfer requires enough money after its previous effect is reversed.
  if (entry.direction === "transfer" && (entry.partition !== oldEntry.partition || entry.amount > oldEntry.amount)) {
    draft.entries.splice(index, 1);
    addEntry(draft, entry);
    draft.entries.pop();
    draft.entries.splice(index, 0, entry);
  } else {
    draft.entries[index] = entry;
  }
}

function deleteEntry(entry) {
  openDialog("Delete transaction?", '<p class="muted">This will remove the entry and reverse its effect on your balances.</p>',
    "Delete transaction", async () => {
      await commit(draft => { draft.entries = draft.entries.filter(item => item.id !== entry.id); });
      done("Transaction deleted");
    }, { danger: true, after: action("Cancel", "close") });
}

function quickEntry(direction) {
  const adding = direction === "in";
  const title = adding ? "Add money" : "Spend money";
  const form = openDialog(title,
    amountField(null, adding ? "Total received in EGP" : "Total spent in EGP")
      + (adding ? routingFields() : partitionField()),
    adding ? "Save income" : "Save spending", async data => {
      const entry = entryFrom(data, { direction });
      await commit(draft => addEntry(draft, entry));
      done(adding ? "Income saved" : "Spending saved");
    });
  if (adding) wireRouting(form, direction);
}

function editEntry(entry) {
  if (entry.direction === "transfer") {
    transfer(entry);
    return;
  }
  const digital = PROVIDERS.includes(entry.source);
  const form = openDialog("Edit transaction", `
    ${entryFields(entry)}
    ${digital ? `<label>Payment source<select name="source">${options(PROVIDERS, entry.source)}</select></label>` : ""}
    ${dateField(entry.date)}${noteField(entry.note)}`, "Save changes", async data => {
    const next = entryFrom(data, entry);
    await commit(draft => replaceEntry(draft, entry, next));
    done("Transaction updated");
  }, { after: action("Delete", "delete-entry", "quiet danger-text", entry.id) });
  wireRouting(form, entry.direction);
}

function transfer(entry) {
  const active = ledger.partitions.filter(p => !p.archived);
  if (!entry && active.length < 2) {
    openDialog("Create a second partition", '<p class="muted">Transfers need two partitions. Give your new partition a name on the next screen.</p>',
      "New partition", () => editPartition());
    return;
  }
  const start = entry?.partition ?? "main";
  const end = entry?.destination ?? active.find(p => p.id !== start)?.id;
  openDialog(entry ? "Edit transfer" : "Transfer money", `
    <div class="form-grid">
    <label>From<select name="partition" required>${partitionOptions(start, entry?.partition)}</select></label>
    <label>To<select name="destination" required>${partitionOptions(end, entry?.destination)}</select></label>
    </div>${amountField(entry?.amount)}${dateField(entry?.date)}${noteField(entry?.note)}`,
    entry ? "Save changes" : "Confirm transfer", async data => {
      if (data.get("partition") === data.get("destination")) throw new Error("Choose two different partitions.");
      const next = entryFrom(data, { ...entry, source: "Transfer", destination: data.get("destination") });
      await commit(draft => replaceEntry(draft, entry, next));
      done(entry ? "Transfer updated" : "Transfer saved");
    }, { after: entry ? action("Delete", "delete-entry", "quiet danger-text", entry.id) : "" });
}

function editPartition(partition) {
  const form = openDialog(partition ? "Edit partition" : "New partition", `
    <label>Name<input name="name" maxlength="40" placeholder="e.g. Emergency fund" value="${escape(partition?.name)}" required></label>
    <div class="partition-setting">
      <label class="check-label"><input name="use-target" type="checkbox" ${partition?.target ? "checked" : ""}>Savings target</label>
      <fieldset data-partition-setting="use-target" aria-label="Savings target" ${partition?.target ? "" : "hidden disabled"}>
        ${amountField(partition?.target, "Target amount in EGP", "target")}
      </fieldset>
    </div>
    <div class="partition-setting">
      <label class="check-label"><input name="use-thresholds" type="checkbox" ${partition?.thresholds ? "checked" : ""}>Budget thresholds</label>
      <fieldset data-partition-setting="use-thresholds" aria-label="Budget thresholds" ${partition?.thresholds ? "" : "hidden disabled"}>
        <div class="form-grid">
          ${amountField(partition?.thresholds?.low, "Okay from (EGP)", "threshold-low")}
          ${amountField(partition?.thresholds?.comfortable, "Free to spend from (EGP)", "threshold-comfortable")}
        </div>
        <p class="field-note">Balances below the first amount show Low on budget.</p>
      </fieldset>
    </div>`,
    partition ? "Save changes" : "Create partition", async data => {
      const name = data.get("name").trim();
      if (!name) throw new Error("Enter a name for this partition.");
      const target = data.has("use-target") ? amountInPiastres(data.get("target")) : undefined;
      if (target === null) throw new Error("Enter a positive savings target with up to two decimal places.");
      let thresholds;
      if (data.has("use-thresholds")) {
        const low = amountInPiastres(data.get("threshold-low"), { allowZero: true });
        const comfortable = amountInPiastres(data.get("threshold-comfortable"));
        if (low === null || comfortable === null || low >= comfortable) {
          throw new Error("Enter a Free to spend amount above the Okay amount. Okay can start at zero.");
        }
        thresholds = { low, comfortable };
      }
      await commit(draft => {
        if (draft.partitions.some(p => !p.archived && p.id !== partition?.id && p.name.toLowerCase() === name.toLowerCase())) {
          throw new Error("A partition already uses that name.");
        }
        const changed = partition ? draft.partitions.find(p => p.id === partition.id) : { id: uid(), archived: false };
        changed.name = name;
        if (target === undefined) delete changed.target;
        else changed.target = target;
        if (thresholds === undefined) delete changed.thresholds;
        else changed.thresholds = thresholds;
        if (!partition) draft.partitions.push(changed);
      });
      done(partition ? "Partition updated" : "Partition created");
    }, { after: partition && partition.id !== "main" ? action("Delete", "delete-partition", "quiet danger-text", partition.id) : "" });
  for (const section of form.querySelectorAll("[data-partition-setting]")) {
    const toggle = form.elements.namedItem(section.dataset.partitionSetting);
    toggle.addEventListener("change", () => {
      section.hidden = section.disabled = !toggle.checked;
    });
  }
}

function deletePartition(partition) {
  const balance = balances(ledger).get(partition.id);
  if (balance !== 0) {
    formError(dialog.querySelector("form"), "Bring this partition to EGP 0.00 before deleting it.");
    return;
  }
  openDialog("Delete partition?", `<p class="muted">${escape(partition.name)} will be removed from your active partitions. Its transaction history will stay available.</p>`,
    "Delete partition", async () => {
      await commit(draft => {
        const index = draft.partitions.findIndex(p => p.id === partition.id);
        if (draft.entries.some(e => e.partition === partition.id || e.destination === partition.id
          || e.allocations?.some(share => share.partition === partition.id))) {
          draft.partitions[index].archived = true;
        } else draft.partitions.splice(index, 1);
      });
      done("Partition deleted");
    }, { danger: true, after: action("Cancel", "close") });
}

function pastePayment() {
  if (!ledger.providers.length) {
    go("settings");
    notify("Enable a payment source before pasting a message.");
    return;
  }
  openDialog("Paste a payment message", `
    <label>Message<textarea name="message" maxlength="3000" rows="5" placeholder="Paste one payment or bank message here" required></textarea></label>
    <label>Source<select name="source">${options([["auto", "Detect from message"], ...ledger.providers], "auto")}</select></label>
    <label>Message date and time<input type="datetime-local" name="date" value="${localDateTime()}" required></label>
    <p class="field-note">If the message includes a full timestamp, the app uses it. Otherwise, set the time above.</p>`,
    "Add to review", async data => {
      const raw = data.get("message").trim();
      if (!raw) throw new Error("Paste a payment message first.");
      const date = parseDate(data.get("date"));
      const message = parseMessage(raw, data.get("source"), date);
      if (!ledger.providers.includes(message.source)) {
        throw new Error("Enable this source in Settings or choose an enabled source here.");
      }
      let id;
      await commit(draft => { id = queuePayment(draft, message, uid()); });
      if (!ledger) return;
      go("review");
      reviewItem(ledger.queue.find(item => item.id === id));
      notify("Payment added to review");
    });
}

function paymentDefaults(item) {
  const first = item.messages[0];
  const source = item.messages.find(message => message.source !== "Other")?.source ?? first.source;
  return {
    amount: first.amount, direction: first.direction, date: first.date, source,
    note: item.messages.find(message => message.reference)?.reference
      ? `Ref ${item.messages.find(message => message.reference).reference}` : ""
  };
}

function reviewItem(item) {
  const props = paymentDefaults(item);
  const form = openDialog("Review payment", `
    ${item.messages.length > 1 ? `<p class="info">${item.messages.length} similar messages were grouped. Save one payment or split the messages to review them individually.</p>` : ""}
    <details class="message-details"><summary>Original ${item.messages.length === 1 ? "message" : "messages"}</summary>
      ${item.messages.map(m => `<div class="message"><small>${escape(m.source)} · ${dateTimeFormat.format(new Date(m.date))}</small><p>${escape(m.raw)}</p></div>`).join("")}</details>
    ${item.messages.some(m => m.foreign) ? '<p class="info">This message mentions another currency. Enter its EGP equivalent if you want to record it.</p>' : ""}
    ${entryFields(props)}
    <label>Payment source<select name="source">${options(PROVIDERS, props.source)}</select></label>
    ${dateField(props.date)}${noteField(props.note)}
    <div id="duplicate-check"></div>`, "Confirm payment", async (data, intent, reviewForm) => {
    const next = intent === "link" ? null : entryFrom(data, { date: props.date, evidence: item.messages });
    const candidates = paymentCandidates(ledger, item, next ?? editedPayment(data, props.date));
    const match = candidates.find(entry => entry.id === data.get("existing"));
    if (intent === "link" && !match) throw new Error("Choose a recorded payment to link.");
    if (intent !== "link" && candidates.length && data.get("distinct") !== "on") {
      showDuplicates(reviewForm, candidates);
      throw new Error("For a separate payment, check that it really is a different transaction.");
    }
    await commit(draft => {
      if (match && intent === "link") {
        const existing = draft.entries.find(entry => entry.id === match.id);
        const combined = [...(existing.evidence ?? []), ...item.messages];
        existing.evidence = [...new Map(combined.map(message => [JSON.stringify(message), message])).values()];
      } else addEntry(draft, next);
      draft.queue = draft.queue.filter(queued => queued.id !== item.id);
    });
    done(intent === "link" ? "Messages linked to the existing payment" : "Payment confirmed");
  }, { after: action("Discard", "discard", "quiet danger-text", item.id)
      + (item.messages.length > 1 ? action("Split", "split", "quiet", item.id) : "") });
  wireRouting(form, props.direction);
  showDuplicates(form, paymentCandidates(ledger, item, props));
  form.addEventListener("change", event => {
    if (!["amount", "direction", "source", "date"].includes(event.target.name)) return;
    showDuplicates(form, paymentCandidates(ledger, item, editedPayment(new FormData(form), props.date)));
  });
}

function editedPayment(data, fallback) {
  const input = data.get("date");
  const date = new Date(input);
  return {
    amount: amountInPiastres(data.get("amount")), direction: data.get("direction") || null,
    source: data.get("source"),
    date: input && Number.isFinite(date.valueOf()) && localDateTime(new Date(fallback)) !== input
      ? date.toISOString() : fallback
  };
}

function showDuplicates(form, candidates) {
  const check = form.querySelector("#duplicate-check");
  check.innerHTML = candidates.length ? `<div class="info duplicate-check">
    <strong>Possible duplicate</strong><p>A nearby payment matches the amount and direction. Link these messages to it to keep one transaction.</p>
    <label>Recorded payment<select name="existing">${options(candidates.map(entry => [entry.id,
      `${entry.source} · ${money(entry.amount)} · ${dateTimeFormat.format(new Date(entry.date))}`]))}</select></label>
    <button type="submit" value="link" class="button secondary" formnovalidate>Link to recorded payment</button>
    <label class="check-label"><input type="checkbox" name="distinct">This is a separate payment</label></div>` : "";
}

function changePassword() {
  openDialog("Change password", `
    <label>Current password<input type="password" name="current" maxlength="256" autocomplete="current-password" required></label>
    <label>New password<input type="password" name="password" minlength="10" maxlength="256" autocomplete="new-password" required></label>
    <label>Confirm new password<input type="password" name="confirmation" minlength="10" maxlength="256" autocomplete="new-password" required></label>
    <p class="field-note">Previously exported backups still use their original passwords.</p>`, "Change password", async data => {
    const password = data.get("password");
    if (password !== data.get("confirmation")) throw new Error("The passwords don’t match.");
    await decrypt(envelope, data.get("current"));
    const newAccess = await makeKey(password);
    await commit(() => {}, newAccess);
    done("Password changed");
  });
}

function exportBackup() {
  const file = new Blob([JSON.stringify(envelope)], { type: "application/json" });
  const url = URL.createObjectURL(file);
  const download = document.createElement("a");
  download.href = url;
  download.download = `MoneyTracker-${today()}.moneytracker`;
  document.body.append(download);
  download.click();
  download.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function restoreBackup() {
  openDialog("Restore a backup", `
    <p class="info">This replaces the current vault with the selected backup. Export the current vault first if you want to keep a copy.</p>
    <label>Backup file<input name="backup" type="file" accept=".moneytracker,application/json" required></label>
    <label>Backup password<input name="password" type="password" maxlength="256" autocomplete="current-password" required></label>
    <label class="check-label"><input type="checkbox" required>Replace my current vault</label>`, "Restore backup", async data => {
    const backup = await readBackup(data.get("backup"));
    const opened = await decrypt(backup, data.get("password"));
    assertLedger(opened.ledger);
    await commit(draft => Object.assign(draft, opened.ledger));
    done("Backup restored");
  });
}

function confirmDiscard(item) {
  openDialog("Discard this review item?", '<p class="muted">The message group will be removed from your queue.</p>', "Discard item", async () => {
    await commit(draft => { draft.queue = draft.queue.filter(queued => queued.id !== item.id); });
    done("Review item discarded");
  }, { danger: true, after: action("Cancel", "review-item", "secondary", item.id) });
}

const commands = {
  page: id => go(id),
  lock,
  close: () => dialog.close(),
  "gate-restore": () => showGate(true),
  "gate-setup": () => showGate(),
  "add-money": () => quickEntry("in"),
  "spend-money": () => quickEntry("out"),
  "edit-entry": id => editEntry(ledger.entries.find(entry => entry.id === id)),
  "delete-entry": id => deleteEntry(ledger.entries.find(entry => entry.id === id)),
  "clear-filters": () => { filters = {}; render(); main.focus({ preventScroll: true }); },
  "new-partition": () => editPartition(),
  "edit-partition": id => editPartition(ledger.partitions.find(p => p.id === id)),
  "delete-partition": id => deletePartition(ledger.partitions.find(p => p.id === id)),
  transfer: () => transfer(),
  up: id => reorder(id, -1),
  down: id => reorder(id, 1),
  paste: pastePayment,
  "review-item": id => reviewItem(ledger.queue.find(item => item.id === id)),
  discard: id => confirmDiscard(ledger.queue.find(item => item.id === id)),
  split: async id => {
    await commit(draft => {
      const index = draft.queue.findIndex(item => item.id === id);
      const separated = draft.queue[index].messages.map(message => ({ id: uid(), messages: [message] }));
      draft.queue.splice(index, 1, ...separated);
    });
    done("Messages split for individual review");
  },
  password: changePassword,
  backup: exportBackup,
  restore: restoreBackup
};

async function reorder(id, step) {
  await commit(draft => {
    const active = draft.partitions.filter(p => !p.archived);
    const index = active.findIndex(p => p.id === id);
    const next = active[index + step];
    if (!next) return;
    const from = draft.partitions.indexOf(active[index]);
    const to = draft.partitions.indexOf(next);
    [draft.partitions[from], draft.partitions[to]] = [draft.partitions[to], draft.partitions[from]];
  });
  if (ledger) {
    [...main.querySelectorAll("button[data-id]")].find(button => button.dataset.id === id
      && button.dataset.action === "edit-partition")?.focus({ preventScroll: true });
    notify("Partition order saved");
  }
}

let handlingClick = false;
document.addEventListener("click", async event => {
  const button = event.target.closest("button[data-action]");
  if (!button || busy || handlingClick) return;
  const { action: command, id } = button.dataset;
  handlingClick = true;
  try {
    await commands[command]?.(id);
  } catch (error) {
    notify(error.message);
  } finally {
    handlingClick = false;
  }
});
for (const eventName of ["pointerdown", "keydown", "input"]) {
  document.addEventListener(eventName, touch, { passive: true });
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    hiddenSince = Date.now();
  } else {
    if (ledger && ((hiddenSince !== null && Date.now() - hiddenSince >= 60_000)
      || Date.now() - idleSince >= 5 * 60_000)) lock();
    hiddenSince = null;
  }
});
window.addEventListener("pagehide", lock);

async function prepareOffline() {
  if (!navigator.serviceWorker) throw new Error("Offline storage is unavailable");
  await navigator.serviceWorker.register("./sw.js", { updateViaCache: "none" });
  await navigator.serviceWorker.ready;
  ready = true;
  const status = document.querySelector("#offline-status");
  if (status) status.textContent = offlineStatus();
}

function offlineStatus() {
  if (ready) return "Ready for offline use on this device.";
  if (offlineError) return "Offline setup failed. Reopen the app with a connection to retry.";
  return "Offline setup is pending. Keep the app open with a connection.";
}

async function start() {
  if (!globalThis.isSecureContext || !globalThis.crypto?.subtle || !window.indexedDB) {
    gateTitle.textContent = "Open MoneyTracker over HTTPS";
    gateDescription.textContent = "The vault needs secure browser storage. Open the hosted HTTPS address on iPhone or use localhost on this computer.";
    return;
  }
  prepareOffline().catch(() => {
    offlineError = true;
    const status = document.querySelector("#offline-status");
    if (status) status.textContent = offlineStatus();
  });
  try {
    db = await openDatabase();
    envelope = await readVault(db);
    showGate();
  } catch {
    gateTitle.textContent = "The vault couldn’t be opened";
    gateDescription.textContent = "Check that browser storage is available, then reopen the app.";
  }
}

start();
