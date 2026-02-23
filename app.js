const round2 = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

const defaults = {
  xmlPath: "salary-config.xml",
  companyRegime: "ОСН"
};

const dom = {
  companyRegime: document.querySelector("#companyRegime"),
  documentDate: document.querySelector("#documentDate"),
  xmlInput: document.querySelector("#xmlInput"),
  addEmployee: document.querySelector("#addEmployee"),
  calculateAll: document.querySelector("#calculateAll"),
  employeeBody: document.querySelector("#employeeBody")
};

const state = {
  config: null,
  employees: []
};

const money = (v) => `${round2(v).toLocaleString("ru-RU", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ₸`;

function textAttr(node, attr, fallback = "") {
  return node?.getAttribute(attr) ?? fallback;
}

function numberAttr(node, attr, fallback = 0) {
  const n = Number(textAttr(node, attr, fallback));
  return Number.isFinite(n) ? n : fallback;
}

function parseXml(xmlText) {
  const doc = new DOMParser().parseFromString(xmlText, "application/xml");
  if (doc.querySelector("parsererror")) {
    throw new Error("Не удалось распарсить XML.");
  }

  const rates = [...doc.querySelectorAll("CurrencyRates > Rate")].map((r) => ({
    date: textAttr(r, "date"),
    unit: textAttr(r, "unit", "KZT"),
    value: numberAttr(r, "value", 1)
  }));

  const accruals = [...doc.querySelectorAll("Accruals > *")].map((n) => ({
    tag: n.tagName,
    name: textAttr(n, "name", n.tagName),
    value: numberAttr(n, "value", 0),
    unit: textAttr(n, "unit", "KZT"),
    formula: textAttr(n, "formula", ""),
    dependsOn: textAttr(n, "dependsOn", "").split(",").map((x) => x.trim()).filter(Boolean),
    applyTo: textAttr(n, "applyTo", "")
  }));

  const deductions = [...doc.querySelectorAll("Deductions > Deduction")].map((d) => ({
    name: textAttr(d, "name"),
    type: textAttr(d, "type", textAttr(d, "name")),
    percent: numberAttr(d, "percent", 0),
    progressive: textAttr(d, "progressive", "false") === "true",
    applyTo: textAttr(d, "applyTo", "").split(",").map((x) => x.trim()).filter(Boolean)
  }));

  const employees = [...doc.querySelectorAll("Employees > Employee")].map((e, i) => ({
    id: textAttr(e, "id", `E${i + 1}`),
    fullName: textAttr(e, "fullName", `Сотрудник ${i + 1}`),
    type: textAttr(e, "type", "Штат"),
    pensioner: textAttr(e, "pensioner", "false") === "true",
    disabled: textAttr(e, "disabled", "false") === "true",
    taxRegime: textAttr(e, "taxRegime", defaults.companyRegime)
  }));

  const taxSettings = {
    mzp: numberAttr(doc.querySelector("TaxSettings > MZP"), "value", 85000),
    ipnRate: numberAttr(doc.querySelector("TaxSettings > IPNRate"), "value", 0.1),
    opvCapMZP: numberAttr(doc.querySelector("TaxSettings > OPV"), "capMZP", 50),
    osmsCapMZP: numberAttr(doc.querySelector("TaxSettings > OSMS"), "capMZP", 10),
    osmsRate: numberAttr(doc.querySelector("TaxSettings > OSMS"), "rate", 0.02)
  };

  return {
    year: textAttr(doc.documentElement, "year", ""),
    rates,
    accruals,
    deductions,
    employees,
    taxSettings
  };
}

function findRate(rates, unit, date) {
  if (!unit || unit === "KZT") return 1;
  const byUnit = rates.filter((r) => r.unit === unit).sort((a, b) => a.date.localeCompare(b.date));
  if (!byUnit.length) return 1;
  const target = byUnit.filter((r) => r.date <= date).pop();
  return (target ?? byUnit[0]).value || 1;
}

function topologicalSort(nodes) {
  const names = new Set(nodes.map((n) => n.name));
  const incoming = new Map(nodes.map((n) => [n.name, new Set(n.dependsOn.filter((d) => names.has(d)))]));
  const queue = [...incoming.entries()].filter(([, deps]) => deps.size === 0).map(([name]) => name);
  const out = [];

  while (queue.length) {
    const name = queue.shift();
    out.push(nodes.find((n) => n.name === name));
    incoming.forEach((deps, otherName) => {
      if (deps.delete(name) && deps.size === 0) queue.push(otherName);
    });
    incoming.delete(name);
  }

  if (incoming.size > 0) {
    throw new Error(`Циклическая зависимость начислений: ${[...incoming.keys()].join(", ")}`);
  }
  return out;
}

function evalFormula(formula, context) {
  if (!formula) return null;
  const sanitized = formula.replace(/[А-Яа-яA-Za-z_][\wА-Яа-я]*/g, (name) => {
    if (Object.hasOwn(context, name)) return String(context[name]);
    return "0";
  });
  try {
    // eslint-disable-next-line no-new-func
    return Number(Function(`"use strict"; return (${sanitized});`)());
  } catch {
    return 0;
  }
}

function buildAccruals(employee, config, documentDate) {
  const sorted = topologicalSort(config.accruals);
  const map = {};
  const lines = [];

  sorted.forEach((a) => {
    if (a.applyTo && !a.applyTo.split(",").includes(employee.type)) {
      return;
    }

    const rate = findRate(config.rates, a.unit, documentDate);
    const formulaValue = evalFormula(a.formula, map);
    const raw = formulaValue ?? a.value;
    const asKZT = round2(raw * rate);
    map[a.name] = asKZT;
    lines.push({ name: a.name, amount: asKZT, unit: "KZT" });
  });

  const total = round2(lines.reduce((sum, x) => sum + x.amount, 0));
  return { lines, total };
}

function deductionAllowed(deduction, employee) {
  return deduction.applyTo.length === 0 || deduction.applyTo.includes(employee.type);
}

function calcDeductions(employee, gross, config) {
  const t = config.taxSettings;
  const capOPV = t.mzp * t.opvCapMZP;
  const capOSMS = t.mzp * t.osmsCapMZP;

  let opv = 0;
  let osms = 0;
  let ipn = 0;
  const lines = [];

  config.deductions.forEach((d) => {
    if (!deductionAllowed(d, employee)) return;

    if (d.type.toUpperCase() === "OPV") {
      if (!employee.pensioner) {
        const base = Math.min(gross, capOPV);
        opv = round2(base * (d.percent || 0.1));
      }
      lines.push({ name: d.name, amount: opv });
      return;
    }

    if (d.type.toUpperCase() === "OSMS") {
      if (!employee.pensioner) {
        const base = Math.min(gross, capOSMS);
        osms = round2(base * t.osmsRate);
      }
      lines.push({ name: d.name, amount: osms });
      return;
    }

    if (d.type.toUpperCase() === "IPN") {
      const disabilityBenefit = employee.disabled ? t.mzp * 0.882 : 0;
      const taxable = Math.max(0, round2(gross - opv - osms - disabilityBenefit));
      const rate = d.progressive
        ? (taxable <= 300000 ? 0.05 : t.ipnRate)
        : t.ipnRate;
      ipn = round2(taxable * rate);
      lines.push({ name: `${d.name}${employee.disabled ? " (льгота)" : ""}`, amount: ipn });
      return;
    }

    const generic = round2(gross * d.percent);
    lines.push({ name: d.name, amount: generic });
  });

  const total = round2(lines.reduce((sum, item) => sum + item.amount, 0));
  return { lines, total };
}

function calculateEmployee(employee, config, documentDate) {
  const accruals = buildAccruals(employee, config, documentDate);
  const deductions = calcDeductions(employee, accruals.total, config);
  const net = round2(accruals.total - deductions.total);
  return { accruals, deductions, net };
}

function rowTemplate(employee) {
  return `<tr data-id="${employee.id}">
    <td>
      <input data-field="fullName" value="${employee.fullName}" />
      <div class="hint mono">${employee.id}</div>
    </td>
    <td>
      <select data-field="type">
        <option value="Штат" ${employee.type === "Штат" ? "selected" : ""}>Штат</option>
        <option value="ГПХ" ${employee.type === "ГПХ" ? "selected" : ""}>ГПХ</option>
      </select>
    </td>
    <td>
      <label><input data-field="pensioner" type="checkbox" ${employee.pensioner ? "checked" : ""}/> Пенсионер</label><br/>
      <label><input data-field="disabled" type="checkbox" ${employee.disabled ? "checked" : ""}/> Инвалид</label>
    </td>
    <td>
      <select data-field="taxRegime">
        <option value="ОСН" ${employee.taxRegime === "ОСН" ? "selected" : ""}>ОСН</option>
        <option value="СНР" ${employee.taxRegime === "СНР" ? "selected" : ""}>СНР</option>
      </select>
    </td>
    <td class="accruals"></td>
    <td class="deductions"></td>
    <td class="net money"></td>
  </tr>`;
}

function syncEmployeesFromTable() {
  const rows = [...dom.employeeBody.querySelectorAll("tr")];
  state.employees = rows.map((row) => {
    const find = (f) => row.querySelector(`[data-field='${f}']`);
    return {
      id: row.dataset.id,
      fullName: find("fullName").value,
      type: find("type").value,
      pensioner: find("pensioner").checked,
      disabled: find("disabled").checked,
      taxRegime: find("taxRegime").value
    };
  });
}

function renderEmployees() {
  dom.employeeBody.innerHTML = state.employees.map(rowTemplate).join("");
}

function calculateAll() {
  syncEmployeesFromTable();
  const documentDate = dom.documentDate.value || `${state.config.year || "2026"}-01-01`;

  [...dom.employeeBody.querySelectorAll("tr")].forEach((row, index) => {
    const employee = state.employees[index];
    const result = calculateEmployee(employee, state.config, documentDate);

    row.querySelector(".accruals").innerHTML = result.accruals.lines
      .map((line) => `<div>${line.name}: <span class='money'>${money(line.amount)}</span></div>`)
      .join("") + `<hr/>Итого: <b class='money'>${money(result.accruals.total)}</b>`;

    row.querySelector(".deductions").innerHTML = result.deductions.lines
      .map((line) => `<div>${line.name}: <span class='money'>${money(line.amount)}</span></div>`)
      .join("") + `<hr/>Итого: <b class='money'>${money(result.deductions.total)}</b>`;

    row.querySelector(".net").textContent = money(result.net);
  });
}

function addEmployee() {
  syncEmployeesFromTable();
  const i = state.employees.length + 1;
  state.employees.push({
    id: `E${i}`,
    fullName: `Новый сотрудник ${i}`,
    type: "Штат",
    pensioner: false,
    disabled: false,
    taxRegime: dom.companyRegime.value
  });
  renderEmployees();
}

async function loadConfigFromText(xmlText) {
  state.config = parseXml(xmlText);
  if (!dom.documentDate.value) {
    dom.documentDate.value = `${state.config.year || "2026"}-01-01`;
  }
  state.employees = state.config.employees;
  renderEmployees();
  calculateAll();
}

async function loadDefaultConfig() {
  const response = await fetch(defaults.xmlPath);
  const text = await response.text();
  await loadConfigFromText(text);
}

dom.companyRegime.value = defaults.companyRegime;
dom.calculateAll.addEventListener("click", calculateAll);
dom.addEmployee.addEventListener("click", addEmployee);
dom.xmlInput.addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  await loadConfigFromText(await file.text());
});

loadDefaultConfig().catch((e) => {
  dom.employeeBody.innerHTML = `<tr><td colspan='7'>Ошибка загрузки XML: ${e.message}</td></tr>`;
});
