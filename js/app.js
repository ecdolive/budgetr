/* ============================================================
   CONSTANTS
   ============================================================ */
const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const MONTHS_FULL = ['January','February','March','April','May','June','July','August','September','October','November','December'];
const MONTH_INDEX = Object.fromEntries(MONTHS.map((m,i)=>[m,i]));
const MONTH_ABBR = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
// Delete-button icon (icons/delete.svg), inlined as markup with
// fill="currentColor" rather than referenced via <img src> or a CSS
// mask-image — both of those load the file as an external resource, which
// some browsers refuse to do for local/file:// pages, silently rendering
// nothing. Inlining sidesteps that entirely and, as a bonus, lets the
// button's own `color` (gray at rest, red on hover — see .icon-btn) drive
// the icon directly, the same way the app's other icon-btn glyphs already do.
const DELETE_ICON_SVG = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M7.25 7.75L7.66682 17.3369C7.71333 18.4066 8.59415 19.25 9.66493 19.25H14.3351C15.4058 19.25 16.2867 18.4066 16.3332 17.3369L16.75 7.75M7.25 7.75H9.5M7.25 7.75H6M16.75 7.75H14.5M16.75 7.75H18M14.5 7.75H9.5M14.5 7.75L14.3264 5.66695C14.2832 5.14866 13.85 4.75 13.3299 4.75H10.6701C10.15 4.75 9.71678 5.14866 9.67359 5.66695L9.5 7.75" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';

/* ============================================================
   CSV PARSING (Fidelity Full View export format). Fidelity has shipped
   two layouts, both supported so older exports still load:
     - current: "Account" / "Type" columns, types like "EXPENSE"
     - older: "Account Name" / "Transaction Type" columns, types like
       "Expenses", plus an optional "Hidden Transaction" column
   ============================================================ */
function parseCSVLine(line){
  const out = [];
  let cur = '', inQuotes = false;
  for (let i=0; i<line.length; i++){
    const c = line[i];
    if (inQuotes){
      if (c === '"'){
        if (line[i+1] === '"'){ cur += '"'; i++; }
        else inQuotes = false;
      } else cur += c;
    } else {
      if (c === '"') inQuotes = true;
      else if (c === ','){ out.push(cur); cur = ''; }
      else cur += c;
    }
  }
  out.push(cur);
  return out.map(s=>s.trim());
}

function parseDate(s){
  // "Jan-05-2026" -> Date
  const m = s.trim().match(/^([A-Za-z]{3})-(\d{1,2})-(\d{4})$/);
  if (!m) return null;
  const abbrev = m[1][0].toUpperCase() + m[1].slice(1).toLowerCase();
  const mi = MONTH_INDEX[abbrev];
  if (mi === undefined) return null;
  return new Date(parseInt(m[3],10), mi, parseInt(m[2],10));
}

// Maps a CSV type value from either export layout onto the spelling the rest
// of the app compares against ('Expenses' / 'Income'). Anything else (e.g.
// transfers) passes through untouched and stays out of both totals.
function normalizeTxnType(s){
  const t = s.toLowerCase();
  if (t === 'expense' || t === 'expenses') return 'Expenses';
  if (t === 'income') return 'Income';
  return s;
}

function parseFidelityCSV(text, sourceName){
  const lines = text.split(/\r\n|\n|\r/);
  const footerIdx = lines.findIndex(l => l.includes('DATA GLOSSARY'));
  const end = footerIdx === -1 ? lines.length : footerIdx;
  if (lines.length < 2) throw new Error(`${sourceName}: file too short to contain a header row`);
  const header = parseCSVLine(lines[1]).map(h=>h.trim());
  const amtIdx = header.findIndex(h => h.startsWith('Amount'));
  if (amtIdx === -1) throw new Error(`${sourceName}: no "Amount" column found — is this a Fidelity Full View export?`);
  const findColumn = (...names) => header.findIndex(h => names.includes(h));
  const idx = {
    date: header.indexOf('Date'),
    description: header.indexOf('Description'),
    amount: amtIdx,
    account: findColumn('Account', 'Account Name'),
    type: findColumn('Type', 'Transaction Type'),
    category: header.indexOf('Category'),
    subcategory: header.indexOf('Subcategory'),
    hidden: header.indexOf('Hidden Transaction'),
  };
  const missing = Object.entries(idx).filter(([k,v])=>v===-1 && k!=='hidden').map(([k])=>k);
  if (missing.length) throw new Error(`${sourceName}: missing expected column(s): ${missing.join(', ')}`);

  const rows = [];
  for (let i=2; i<end; i++){
    const raw = lines[i];
    if (!raw || !raw.trim()) continue;
    const cells = parseCSVLine(raw);
    if (cells.length < header.length - 1) continue;
    if (idx.hidden !== -1 && cells[idx.hidden] === 'Yes') continue;
    const date = parseDate(cells[idx.date]);
    const amount = parseFloat(String(cells[idx.amount]).replace(/[$,]/g,''));
    if (!date || isNaN(amount)) continue;
    rows.push({
      date, amount,
      description: cells[idx.description] || '',
      account: cells[idx.account] || '',
      type: normalizeTxnType(cells[idx.type] || ''),
      category: cells[idx.category] || '',
      subcategory: cells[idx.subcategory] || '',
    });
  }
  return rows;
}

function dedupKey(r){
  return [r.date.toISOString().slice(0,10), r.description, r.amount, r.account, r.category, r.subcategory].join('|');
}

/* ============================================================
   AGGREGATION — extended to build an Income subcategory tree
   (flat: CSV "Category" field becomes the row) in addition to
   the existing Expenses category → subcategory tree.
   ============================================================ */
function aggregate(allRows, sourceFiles){
  const seen = new Set();
  const rows = [];
  for (const r of allRows){
    const k = dedupKey(r);
    if (seen.has(k)) continue;
    seen.add(k);
    rows.push(r);
  }

  // Detect the "year" this dataset represents (most common year among rows),
  // used for daily-frequency budget resolution (leap years etc).
  const yearCounts = new Map();
  rows.forEach(r=>{
    const y = r.date.getFullYear();
    yearCounts.set(y, (yearCounts.get(y)||0)+1);
  });
  let year = new Date().getFullYear();
  let bestCount = -1;
  yearCounts.forEach((count,y)=>{ if (count > bestCount){ bestCount = count; year = y; } });

  const monthsPresentSet = new Set();
  rows.forEach(r => monthsPresentSet.add(r.date.getMonth()));
  const monthsPresent = [...monthsPresentSet].sort((a,b)=>a-b);
  const currentMonthIndex = monthsPresent.length ? monthsPresent[monthsPresent.length-1] : null;
  // "Today", for per-diem forecasting (see itemCurrentMonthSplit) — the
  // latest day-of-month among transactions actually falling in
  // currentMonthIndex, not just the single latest date overall, so it
  // stays consistent with how currentMonthIndex itself is derived above.
  const currentDay = currentMonthIndex === null ? null :
    rows.reduce((max,r)=> r.date.getMonth()===currentMonthIndex ? Math.max(max, r.date.getDate()) : max, 0);

  const income = new Array(12).fill(0);
  rows.filter(r=>r.type==='Income').forEach(r=>{ income[r.date.getMonth()] += r.amount; });

  // Income tree — top level keyed on CSV "Subcategory" (Income's Category
  // is always "Income", so Subcategory is the row grouping), same shape as
  // the expense category/subcategory tree below: each top-level row's
  // children are transactions rolled up by identical description, so
  // repeat income (e.g. the same employer's paycheck) collapses into one
  // selectable row instead of one per transaction.
  const incomeMap = new Map();
  rows.filter(r=>r.type==='Income').forEach(r=>{
    const mi = r.date.getMonth();
    const name = r.subcategory || '(Uncategorized)';
    if (!incomeMap.has(name)) incomeMap.set(name, new Map());
    const descMap = incomeMap.get(name);
    const desc = r.description || '(No description)';
    if (!descMap.has(desc)) descMap.set(desc, new Array(12).fill(0));
    descMap.get(desc)[mi] += r.amount;
  });
  const incomeSubcats = [...incomeMap.entries()].map(([name, descMap])=>{
    const subcategories = [...descMap.entries()].map(([dname, monthly])=>({
      name: dname,
      monthly: monthly.map(v=>Math.round(v*100)/100),
      yearly: Math.round(monthly.reduce((a,b)=>a+b,0)*100)/100,
    })).sort((a,b)=>b.yearly-a.yearly);
    const monthly = new Array(12).fill(0);
    subcategories.forEach(s=>s.monthly.forEach((v,i)=>monthly[i]+=v));
    return {
      name,
      monthly: monthly.map(v=>Math.round(v*100)/100),
      yearly: Math.round(monthly.reduce((a,b)=>a+b,0)*100)/100,
      subcategories,
    };
  }).sort((a,b)=>b.yearly-a.yearly);

  // Expenses category -> subcategory tree, netting refunds (positive expense
  // amounts) against spending rather than abs()-ing them into extra spend.
  const catMap = new Map();
  rows.filter(r=>r.type==='Expenses').forEach(r=>{
    const mi = r.date.getMonth();
    if (!catMap.has(r.category)) catMap.set(r.category, new Map());
    const subMap = catMap.get(r.category);
    if (!subMap.has(r.subcategory)) subMap.set(r.subcategory, new Array(12).fill(0));
    subMap.get(r.subcategory)[mi] += -r.amount;
  });

  let categories = [...catMap.entries()].map(([name, subMap])=>{
    const subcategories = [...subMap.entries()].map(([sname, monthly])=>({
      name: sname,
      monthly: monthly.map(v=>Math.round(v*100)/100),
      yearly: Math.round(monthly.reduce((a,b)=>a+b,0)*100)/100,
    })).sort((a,b)=>b.yearly-a.yearly);
    const monthly = new Array(12).fill(0);
    subcategories.forEach(s=>s.monthly.forEach((v,i)=>monthly[i]+=v));
    return {
      name,
      monthly: monthly.map(v=>Math.round(v*100)/100),
      yearly: Math.round(monthly.reduce((a,b)=>a+b,0)*100)/100,
      subcategories,
    };
  }).sort((a,b)=>b.yearly-a.yearly);

  const expenses = new Array(12).fill(0);
  categories.forEach(c=>c.monthly.forEach((v,i)=>expenses[i]+=v));
  const net = income.map((v,i)=>Math.round((v-expenses[i])*100)/100);

  const transactions = rows.slice().sort((a,b)=>a.date-b.date).map(r=>({
    date: r.date.toISOString().slice(0,10),
    month: r.date.getMonth(),
    description: r.description,
    amount: Math.round(r.amount*100)/100,
    category: r.category,
    subcategory: r.subcategory,
    account: r.account,
    type: r.type,
  }));

  return {
    year, months: MONTHS, monthsPresent, currentMonthIndex, currentDay,
    income: income.map(v=>Math.round(v*100)/100),
    incomeSubcats,
    expenses: expenses.map(v=>Math.round(v*100)/100),
    net, categories, transactions, sourceFiles,
  };
}

function emptyData(){
  return {
    year: new Date().getFullYear(), months: MONTHS, monthsPresent: [], currentMonthIndex: null, currentDay: null,
    income: new Array(12).fill(0), incomeSubcats: [],
    expenses: new Array(12).fill(0), net: new Array(12).fill(0), categories: [],
    transactions: [], sourceFiles: [],
  };
}

/* ============================================================
   BUDGETS — line-item schema + resolver
   {
     "Expenses": { "<Category>": { "<Subcategory>": [ {freq,amountType,linkedDescriptions,label,amount}, ... ] } },
     "Income":   { "<Subcategory>": [ {freq,amountType,linkedDescriptions,label,amount}, ... ] }
   }
   freq: "monthly" (scalar or 12-array) | 3-letter month code ("jan".."dec",
         scalar, one-time). "daily" is also still accepted when reading —
         see isPerDiemItem below — but the editor no longer writes it.
   amountType: "monthly" (default — amount is the flat total for whichever
         month(s) freq applies to) | "perDiem" (amount is a per-day rate,
         scaled by the number of days in each of those months).
   linkedDescriptions: string[] (default []) — raw transaction descriptions
         (see budget-editor's "Link" control on each item) this item is
         explicitly tied to. Only meaningful for a non-per-diem item, and
         only changes anything for the CURRENT month: see resolveBudgets'
         linked/unlinked split for how a linked item's matched actual
         spend this month combines with its plan (a "spending cap" —
         forecast is whichever's bigger of the two), and how unlinked
         items/unclaimed actual spend fall back to the old subcategory-
         level comparison.
   ============================================================ */
function daysInMonth(year, monthIndex){ return new Date(year, monthIndex+1, 0).getDate(); }
// Days left in a month counting from (and including) currentDay+1 through
// the end of the month — e.g. August (31 days) with currentDay 17 leaves
// 14. Clamped to 0 so a month already fully behind "today" never goes
// negative.
function remainingDaysInMonth(year, monthIndex, currentDay){
  if (currentDay == null) return 0;
  return Math.max(0, daysInMonth(year, monthIndex) - currentDay);
}

// Normalizes a line item's freq into either null ("every month" — the
// "monthly" string, the legacy "daily" string, or nullish) or an array of
// lowercase 3-letter month codes it targets — a single-element array for
// the original one-time-item shape (freq: "jun"), or a multi-element array
// for an item that targets a specific, non-exhaustive SET of months at
// once (freq: ["jun","dec"] — see openAddBudgetItemModal's Months picker,
// which produces this shape whenever 2-11 individual months are selected
// together, rather than creating one separate item per month). Centralizes
// every place that used to compare freq to "monthly"/a single month code
// directly.
function freqMonthCodes(freq){
  if (freq == null) return null;
  if (Array.isArray(freq)) return freq.map(f=>String(f).toLowerCase());
  const f = String(freq).toLowerCase();
  if (f === 'monthly' || f === 'daily') return null;
  return [f];
}

// A line item counts as per diem either via the current amountType field,
// or — for line items saved before that field existed — via the legacy
// freq:"daily" value, which meant exactly the same thing (a per-day rate,
// applied every month). Budget-editor items get freq:"daily" normalized
// away on load (see budgetsRawToDraft), but raw BUDGETS_RAW read directly
// off disk (the read-only Plan/YTD/Forecast views, until the file is
// re-exported) can still carry it, so both forms are checked everywhere a
// line item's amount type matters.
function isPerDiemItem(item){
  return item.amountType === 'perDiem' || (typeof item.freq === 'string' && item.freq.toLowerCase() === 'daily');
}

// Whether a line item's freq targets the given month at all — "monthly"
// (recurring every month, see freqMonthCodes) always does; a specific
// month or set of months only targets those.
function itemAppliesToMonth(item, monthIndex){
  const codes = freqMonthCodes(item.freq);
  return codes === null || codes.includes(MONTH_ABBR[monthIndex]);
}

function resolveLineItem(item, year){
  const arr = new Array(12).fill(0);
  const codes = freqMonthCodes(item.freq);
  const perDiem = isPerDiemItem(item);
  const monthValue = (monthIndex) => {
    const v = Number(item.amount)||0;
    return perDiem ? v * daysInMonth(year, monthIndex) : v;
  };
  if (codes === null){
    if (Array.isArray(item.amount)){
      // An explicit 12-value array is already a literal total per month —
      // amountType doesn't apply to it.
      for (let i=0;i<12;i++) arr[i] = item.amount[i] || 0;
    } else {
      for (let i=0;i<12;i++) arr[i] = monthValue(i);
    }
  } else {
    codes.forEach(c=>{
      const mi = MONTH_ABBR.indexOf(c);
      if (mi !== -1) arr[mi] = monthValue(mi);
    });
  }
  return arr.map(v=>Math.round(v*100)/100);
}

// This line item's contribution to the CURRENT (possibly partial) month
// specifically, split into two pieces that combine differently with actual
// spend in the Forecast pill (see projectedMonthly):
//   - flat: a per-month (non-per-diem) item's ordinary full-month value,
//     which merges into the existing actual-vs-full-month-plan comparison.
//   - perDiemRemaining: a per diem item's rate times only the days left in
//     the month, always added on top of that comparison — e.g. a $10/day
//     item with 14 days left in August contributes $140 here, regardless
//     of what's already been spent this month.
// Returns zeros when there's no current month to speak of, when the item
// doesn't apply to it, or (for an explicit per-month array amount, which
// has no meaningful per diem interpretation) always via the flat side.
function itemCurrentMonthSplit(item, year, cmi, currentDay){
  if (cmi == null) return { flat: 0, perDiemRemaining: 0 };
  if (!itemAppliesToMonth(item, cmi)) return { flat: 0, perDiemRemaining: 0 };
  if (Array.isArray(item.amount)){
    return { flat: item.amount[cmi] || 0, perDiemRemaining: 0 };
  }
  const v = Number(item.amount) || 0;
  if (isPerDiemItem(item)){
    return { flat: 0, perDiemRemaining: v * remainingDaysInMonth(year, cmi, currentDay) };
  }
  return { flat: v, perDiemRemaining: 0 };
}

// A transaction's category/subcategory fields mean something different per
// type (see aggregate()'s income-tree comment): an Expense transaction's
// own category/subcategory line up directly with the budget's Category ->
// Subcategory; an Income transaction's budget "Category" is actually its
// CSV Subcategory (the source, e.g. "Salary") and its budget "Subcategory"
// is actually its Description (income is rolled up per unique description).
function transactionMatchesBudgetSlot(t, txnType, catName, subName){
  if (txnType === 'Income') return t.subcategory === catName && t.description === subName;
  return t.category === catName && t.subcategory === subName;
}

// Sum of this month's actual transactions (in the given budget slot) whose
// description is one of this item's linkedDescriptions — the "matched
// actual" side of a linked item's spending-cap comparison (see
// resolveBudgets). Signed the same way item.amount already is (negative
// for an expense), since transaction amounts share that same convention.
// `claimed` (shared across every item in the same subcategory/month call
// site — see resolveBudgets) tracks which actual transactions another item
// already counted as its own matched actual: a transaction is claimed by
// at most one item, in list order, so e.g. two items modeling the same
// twice-a-month paycheck off one shared description each get their own
// real deposit rather than both independently matching (and so both
// appearing "already covered by actual") the same single deposit.
function itemMatchedActual(transactions, txnType, catName, subName, cmi, linkedDescriptions, claimed){
  if (cmi == null || !linkedDescriptions || !linkedDescriptions.length) return 0;
  const set = new Set(linkedDescriptions);
  return transactions.reduce((sum,t)=>{
    if (t.type !== txnType || t.month !== cmi || !set.has(t.description)) return sum;
    // A linked description already pins the match precisely — for Income
    // this only needs the transaction's source (subcategory) to agree with
    // the item's own Category, not its own (freely-typed) Subcategory too.
    // transactionMatchesBudgetSlot's exact description-equals-Subcategory
    // check assumes the older one-description-per-item model, which an
    // item that explicitly links a different-named set of descriptions
    // (see openAddBudgetItemModal's income linking) intentionally breaks
    // away from.
    if (txnType === 'Income'){
      if (t.subcategory !== catName) return sum;
    } else if (!transactionMatchesBudgetSlot(t, txnType, catName, subName)){
      return sum;
    }
    if (claimed){
      if (claimed.has(t)) return sum;
      claimed.add(t);
    }
    return sum + t.amount;
  }, 0);
}

function resolveBudgets(raw, year, cmi, currentDay, transactions){
  const txns = transactions || [];
  // Expenses and Income share the same Category -> Subcategory -> items
  // shape, so both groups resolve through the same logic.
  const resolveGroup = (groupRaw, txnType) => {
    const out = {};
    Object.entries(groupRaw||{}).forEach(([catName, subs])=>{
      out[catName] = {};
      Object.entries(subs||{}).forEach(([subName, items])=>{
        const list = Array.isArray(items) ? items : [];
        const resolvedItems = list.map(it=>({
          freq: it.freq, amountType: it.amountType,
          linkedDescriptions: Array.isArray(it.linkedDescriptions) ? it.linkedDescriptions.slice() : [],
          label: it.label||subName, amount: it.amount, dayOfMonth: it.dayOfMonth,
          monthly: resolveLineItem(it, year),
        }));
        const monthly = new Array(12).fill(0);
        resolvedItems.forEach(it=>it.monthly.forEach((v,i)=>monthly[i]+=v));

        // Current month's figure — per diem items keep contributing their
        // always-additive remaining-days amount exactly as before (see
        // itemCurrentMonthSplit). Flat items split into linked (this
        // item's own matched-actual-vs-planned spending-cap comparison —
        // see itemMatchedActual) and unlinked (pooled with whatever actual
        // spend nothing has claimed yet, compared the old subcategory-wide
        // whichever's-bigger way). A subcategory where nothing is linked
        // degrades to exactly the old behavior: linkedForecast is 0, and
        // the unlinked pool covers every item and every actual dollar.
        let perDiemRemainingCmi = 0;
        let linkedForecastCmi = 0;
        let unlinkedPlanCmi = 0;
        const claimedDescriptions = new Set();
        list.forEach(it=>{
          if (!isPerDiemItem(it) && it.linkedDescriptions && it.linkedDescriptions.length){
            it.linkedDescriptions.forEach(d=>claimedDescriptions.add(d));
          }
        });
        // Shared across every linked item below (list order) so a single
        // real transaction only ever counts as ONE item's matched actual —
        // see itemMatchedActual.
        const claimedTxnsCmi = new Set();
        list.forEach(it=>{
          const split = itemCurrentMonthSplit(it, year, cmi, currentDay);
          perDiemRemainingCmi += split.perDiemRemaining;
          if (isPerDiemItem(it) || cmi == null || !itemAppliesToMonth(it, cmi)) return;
          const hasLinks = it.linkedDescriptions && it.linkedDescriptions.length > 0;
          if (!hasLinks){
            unlinkedPlanCmi += split.flat;
            return;
          }
          const matched = itemMatchedActual(txns, txnType, catName, subName, cmi, it.linkedDescriptions, claimedTxnsCmi);
          const planned = split.flat;
          linkedForecastCmi += Math.abs(matched) > Math.abs(planned) ? matched : planned;
        });
        const residualActual = cmi == null ? 0 : txns.reduce((sum,t)=>{
          if (t.type !== txnType || t.month !== cmi || claimedDescriptions.has(t.description)) return sum;
          if (!transactionMatchesBudgetSlot(t, txnType, catName, subName)) return sum;
          return sum + t.amount;
        }, 0);
        const unlinkedForecastCmi = Math.abs(residualActual) > Math.abs(unlinkedPlanCmi) ? residualActual : unlinkedPlanCmi;
        const flatCmi = linkedForecastCmi + unlinkedForecastCmi;

        out[catName][subName] = {
          monthly: monthly.map(v=>Math.round(v*100)/100), items: resolvedItems,
          flatCmi: Math.round(flatCmi*100)/100,
          perDiemRemainingCmi: Math.round(perDiemRemainingCmi*100)/100,
        };
      });
    });
    return out;
  };
  return {
    expenses: resolveGroup(raw && raw.Expenses, 'Expenses'),
    income: resolveGroup(raw && raw.Income, 'Income'),
  };
}

// Derived, aggregated views built once per render from the resolved budgets.
function buildBudgetRollups(resolved, categories, incomeSubcats){
  // Expense category monthly = sum of its subcats' monthly, SIGN-FLIPPED to a
  // positive "planned spend" magnitude (matches Actual sign convention).
  const expenseCategoryMonthly = {}; // catName -> [12] positive
  const expenseSubMonthly = {};      // "cat||sub" -> [12] positive
  // Current-month figures (see resolveBudgets) — flatCmi is already a
  // fully-resolved forecast (linked items' spending-cap comparisons plus
  // the unlinked pool's whichever's-bigger), and perDiemRemainingCmi is
  // the always-additive per diem remainder — rolled up the same bottom-up
  // way and sign-flipped alongside monthly. catName/"cat||sub" -> scalar
  // positive, used only by the Forecast pill's current-month figure (see
  // projectedMonthly, which now just adds these two together).
  const expenseCategoryFlatCmi = {};
  const expenseCategoryPerDiemRemainingCmi = {};
  const expenseSubFlatCmi = {};
  const expenseSubPerDiemRemainingCmi = {};
  Object.entries(resolved.expenses).forEach(([catName, subs])=>{
    const catArr = new Array(12).fill(0);
    let catFlat = 0, catPerDiemRemaining = 0;
    Object.entries(subs).forEach(([subName, subData])=>{
      const posArr = subData.monthly.map(v=>-v);
      const key = catName+'||'+subName;
      expenseSubMonthly[key] = posArr;
      posArr.forEach((v,i)=>catArr[i]+=v);
      expenseSubFlatCmi[key] = -subData.flatCmi;
      expenseSubPerDiemRemainingCmi[key] = -subData.perDiemRemainingCmi;
      catFlat += expenseSubFlatCmi[key];
      catPerDiemRemaining += expenseSubPerDiemRemainingCmi[key];
    });
    expenseCategoryMonthly[catName] = catArr.map(v=>Math.round(v*100)/100);
    expenseCategoryFlatCmi[catName] = Math.round(catFlat*100)/100;
    expenseCategoryPerDiemRemainingCmi[catName] = Math.round(catPerDiemRemaining*100)/100;
  });
  const expenseTotalMonthly = new Array(12).fill(0);
  Object.values(expenseCategoryMonthly).forEach(arr=>arr.forEach((v,i)=>expenseTotalMonthly[i]+=v));
  const expenseTotalFlatCmi = Object.values(expenseCategoryFlatCmi).reduce((a,b)=>a+b,0);
  const expenseTotalPerDiemRemainingCmi = Object.values(expenseCategoryPerDiemRemainingCmi).reduce((a,b)=>a+b,0);

  // Income category (source) monthly = sum of its subcategories' (rolled-up
  // description) monthly — already positive, no sign flip needed. Same
  // bottom-up shape as expenses above.
  const incomeCategoryMonthly = {}; // catName -> [12] positive
  const incomeSubMonthly = {};      // "cat||sub" -> [12] positive
  const incomeCategoryFlatCmi = {};
  const incomeCategoryPerDiemRemainingCmi = {};
  const incomeSubFlatCmi = {};
  const incomeSubPerDiemRemainingCmi = {};
  Object.entries(resolved.income).forEach(([catName, subs])=>{
    const catArr = new Array(12).fill(0);
    let catFlat = 0, catPerDiemRemaining = 0;
    Object.entries(subs).forEach(([subName, subData])=>{
      const key = catName+'||'+subName;
      incomeSubMonthly[key] = subData.monthly.slice();
      subData.monthly.forEach((v,i)=>catArr[i]+=v);
      incomeSubFlatCmi[key] = subData.flatCmi;
      incomeSubPerDiemRemainingCmi[key] = subData.perDiemRemainingCmi;
      catFlat += incomeSubFlatCmi[key];
      catPerDiemRemaining += incomeSubPerDiemRemainingCmi[key];
    });
    incomeCategoryMonthly[catName] = catArr.map(v=>Math.round(v*100)/100);
    incomeCategoryFlatCmi[catName] = Math.round(catFlat*100)/100;
    incomeCategoryPerDiemRemainingCmi[catName] = Math.round(catPerDiemRemaining*100)/100;
  });
  const incomeTotalMonthly = new Array(12).fill(0);
  Object.values(incomeCategoryMonthly).forEach(arr=>arr.forEach((v,i)=>incomeTotalMonthly[i]+=v));
  const incomeTotalFlatCmi = Object.values(incomeCategoryFlatCmi).reduce((a,b)=>a+b,0);
  const incomeTotalPerDiemRemainingCmi = Object.values(incomeCategoryPerDiemRemainingCmi).reduce((a,b)=>a+b,0);

  return {
    expenseCategoryMonthly, expenseSubMonthly, expenseTotalMonthly,
    incomeCategoryMonthly, incomeSubMonthly, incomeTotalMonthly,
    expenseCategoryFlatCmi, expenseCategoryPerDiemRemainingCmi,
    expenseSubFlatCmi, expenseSubPerDiemRemainingCmi,
    expenseTotalFlatCmi, expenseTotalPerDiemRemainingCmi,
    incomeCategoryFlatCmi, incomeCategoryPerDiemRemainingCmi,
    incomeSubFlatCmi, incomeSubPerDiemRemainingCmi,
    incomeTotalFlatCmi, incomeTotalPerDiemRemainingCmi,
  };
}

// One line item's contribution to a single month's per-day net delta array
// (`netDaily`, 1-indexed by day-of-year count) — landing as a single jump
// on its Day of the month (clamped to the month's actual last day when
// that day doesn't exist there, e.g. Feb or a 30-day month's 31st) when
// one's set and the item isn't per-diem, or spread evenly across every day
// of the month otherwise (a per-diem item's own daily rate, or just an
// even share of a flat monthly item with no particular due date — which
// reproduces the same cumulative shape the old month-to-month linear
// interpolation used to produce). Shared by dailyBudgetPoints below (every
// month, pure plan) and forecastRemainingDailyPoints (future months of the
// Forecast line, where the plan and the forecast are the same thing).
function addMonthlyItemDaily(netDaily, it, year, mi, monthEnds){
  const amt = it.monthly[mi];
  if (!amt) return;
  const dim = daysInMonth(year, mi);
  const monthStartDc = mi===0 ? 0 : monthEnds[mi-1];
  if (!isPerDiemItem(it) && it.dayOfMonth){
    const day = Math.min(Number(it.dayOfMonth), dim);
    netDaily[monthStartDc+day] += amt;
  } else {
    const perDay = amt/dim;
    for (let d=1; d<=dim; d++) netDaily[monthStartDc+d] += perDay;
  }
}
// Runs `fn(it)` for every line item across both Income and Expenses in a
// resolved budget (see resolveBudgets) — the common "every item everywhere"
// walk dailyBudgetPoints and forecastRemainingDailyPoints both need.
function walkBudgetItems(resolved, fn){
  const walkGroup = group => Object.values(group).forEach(subs=>
    Object.values(subs).forEach(sub=>sub.items.forEach(fn)));
  walkGroup(resolved.income);
  walkGroup(resolved.expenses);
}

// Day-of-year net budget series for the Year Net Cash Flow chart's
// Budgeted line (see renderYearNetChart) — one point per calendar day
// instead of just the 12 month-end totals, so an item with a Day of the
// month set (see openAddBudgetItemModal) can land its whole month's amount
// as a single jump on that specific day rather than smearing it evenly
// across the month. `resolved` is BUDGETS (resolveBudgets' output); its
// items already carry a signed `monthly` total per month (negative for
// expenses, positive for income — see buildBudgetRollups), so summing
// every item's contribution straight from those is enough, with no
// separate income/expense sign-handling needed here.
function dailyBudgetPoints(resolved, year, monthEnds){
  const totalDays = monthEnds[11];
  const netDaily = new Array(totalDays+1).fill(0); // 1-indexed by day-of-year count
  walkBudgetItems(resolved, it=>{
    for (let mi=0; mi<12; mi++) addMonthlyItemDaily(netDaily, it, year, mi, monthEnds);
  });
  const points = [[0,0]];
  let cum = 0;
  for (let dc=1; dc<=totalDays; dc++){
    cum += netDaily[dc];
    points.push([dc, Math.round(cum*100)/100]);
  }
  return points;
}

// Day-exact continuation of the Year Net Cash Flow chart's Forecast line
// from "today" (day `currentDay` of month `cmi`) through year end. Every
// month after the current one is just the plain plan (see
// projectedMonthly's `else` branch), so it's placed exactly like
// dailyBudgetPoints — day-exact or spread evenly via addMonthlyItemDaily,
// no blending needed. The current month is the one exception: the days up
// through today are already real actuals (handled by the caller), and
// `netProjectedCmi` (the Forecast pill's own current-month figure — a
// linked item's matched-actual-vs-planned spending cap, or the unlinked
// pool's whichever's-bigger) can differ from a plain sum of this month's
// item plans, so there's no one true amount to place on each item's own
// day the way a pure-plan month can. Instead, only items whose Day of the
// month still lies strictly ahead of today get placed exactly, each on its
// own (unadjusted plan) amount; everything else for this month — no day
// set, a per-diem rate, or a day that's already passed — pools into one
// "remaining value", sized as whatever's left of netProjectedCmi once
// those exact placements are subtracted out, and spread evenly across the
// days still left in the month. That residual sizing is what keeps the
// month's total exactly matching netProjectedCmi regardless of how its
// pieces land day to day. Returns cumulative deltas relative to today (the
// caller adds its own running actual-to-date total on top).
function forecastRemainingDailyPoints(resolved, year, monthEnds, cmi, currentDay, netProjectedCmi, monthToDateActual){
  const totalDays = monthEnds[11];
  const todayCount = dayOfYearEnd(year, cmi, currentDay);
  const netDaily = new Array(totalDays+1).fill(0);

  const dim = daysInMonth(year, cmi);
  const monthStartDc = cmi===0 ? 0 : monthEnds[cmi-1];
  const remainingDays = dim - currentDay;
  const remainingMonthNet = Math.round((netProjectedCmi - monthToDateActual)*100)/100;
  if (remainingDays <= 0){
    // Already the last day of the month — nothing left to spread across,
    // so whatever's still unaccounted for lands all at once, today.
    netDaily[todayCount] += remainingMonthNet;
  } else {
    let reservedSum = 0;
    walkBudgetItems(resolved, it=>{
      const amt = it.monthly[cmi];
      if (!amt || isPerDiemItem(it) || !it.dayOfMonth || Number(it.dayOfMonth) <= currentDay) return;
      const day = Math.min(Number(it.dayOfMonth), dim);
      netDaily[monthStartDc+day] += amt;
      reservedSum += amt;
    });
    const perDay = (remainingMonthNet - reservedSum) / remainingDays;
    for (let d=currentDay+1; d<=dim; d++) netDaily[monthStartDc+d] += perDay;
  }

  // Every month after the current one — unlike the current month above,
  // this is exactly dailyBudgetPoints' own per-item placement, just
  // starting from cmi+1 instead of 0.
  walkBudgetItems(resolved, it=>{
    for (let mi=cmi+1; mi<12; mi++) addMonthlyItemDaily(netDaily, it, year, mi, monthEnds);
  });

  // Starts at todayCount itself, not todayCount+1 — normally a no-op (the
  // caller's own [todayCount, running] point already covers today, and
  // netDaily[todayCount] is always 0 here since every placement above
  // starts strictly after it), but the remainingDays<=0 case above deposits
  // its leftover amount directly on todayCount, and it needs to actually be
  // read back out rather than silently sitting before this loop's start.
  const points = [];
  let cum = 0;
  for (let dc=todayCount; dc<=totalDays; dc++){
    cum += netDaily[dc];
    points.push([dc, Math.round(cum*100)/100]);
  }
  return points;
}

function emptyBudgets(){ return { Expenses: {}, Income: {} }; }

/* ============================================================
   BUDGET EDITOR — converts the raw {Expenses,Income} JSON to/from an
   id-keyed working draft (so category/subcategory names can be freely
   renamed in text inputs without key-collision issues), plus the totals
   math shared by the editor's live per-row/category/right-panel numbers.
   ============================================================ */
let _budgetIdSeq = 1;
function nextBudgetId(){ return 'b' + (_budgetIdSeq++); }

function budgetsRawToDraft(raw){
  // Normalizes the legacy freq:"daily" value (see isPerDiemItem) into the
  // current freq/amountType pair as soon as a raw item enters the editor,
  // so the editor's two dropdowns always agree with what's actually
  // stored — resolveLineItem/itemCurrentMonthSplit still accept the
  // legacy form directly for files that never get re-opened here.
  const toItems = (items, fallbackLabel) => (Array.isArray(items) ? items : []).map(it => {
    const legacyDaily = typeof it.freq === 'string' && it.freq.toLowerCase() === 'daily';
    return {
      id: nextBudgetId(),
      freq: legacyDaily ? 'monthly' : (it.freq || 'monthly'),
      amountType: it.amountType || (legacyDaily ? 'perDiem' : 'monthly'),
      linkedDescriptions: Array.isArray(it.linkedDescriptions) ? it.linkedDescriptions.slice() : [],
      label: it.label != null ? it.label : fallbackLabel,
      amount: it.amount,
      dayOfMonth: it.dayOfMonth,
    };
  });
  // Expenses and Income share the same Category -> Subcategory -> items
  // shape, so both groups convert through the same logic.
  const toCategories = (groupRaw) => Object.entries(groupRaw || {}).map(([catName, subs]) => ({
    id: nextBudgetId(),
    name: catName,
    subcategories: Object.entries(subs || {}).map(([subName, items]) => ({
      id: nextBudgetId(),
      name: subName,
      items: toItems(items, subName),
    })),
  }));
  return {
    expenses: toCategories(raw && raw.Expenses),
    income: toCategories(raw && raw.Income),
  };
}

function draftToBudgetsRaw(draft){
  const serializeItems = (items) => items
    .filter(it => (it.label && it.label.trim()) || it.amount)
    .map(it => ({
      freq: it.freq, amountType: it.amountType || 'monthly',
      linkedDescriptions: Array.isArray(it.linkedDescriptions) ? it.linkedDescriptions.slice() : [],
      label: it.label, amount: it.amount,
      dayOfMonth: it.dayOfMonth,
    }));
  const serializeCategories = (list) => {
    const out = {};
    list.forEach(cat => {
      const catName = cat.name.trim();
      if (!catName) return;
      const subs = {};
      cat.subcategories.forEach(sub => {
        const subName = sub.name.trim();
        if (!subName) return;
        subs[subName] = serializeItems(sub.items);
      });
      out[catName] = subs;
    });
    return out;
  };
  return {
    Expenses: serializeCategories(draft.expenses),
    Income: serializeCategories(draft.income),
  };
}

// Sign convention matches the raw JSON: expense item amounts are stored
// negative (spend), income item amounts positive — same as everywhere
// else BUDGETS is consumed (see buildBudgetRollups above). The editor UI
// always displays/accepts positive numbers for expenses and flips the
// sign on read/write so users never have to think about it.
function budgetItemMonthly(item){
  return resolveLineItem({ freq: item.freq, amountType: item.amountType, amount: item.amount }, DATA.year);
}
function budgetItemYearTotal(item){
  return budgetItemMonthly(item).reduce((a, b) => a + b, 0);
}
function budgetSubMonthly(sub){
  const out = new Array(12).fill(0);
  sub.items.forEach(it => budgetItemMonthly(it).forEach((v,i)=>out[i]+=v));
  return out.map(v=>Math.round(v*100)/100);
}
function budgetSubYearTotal(sub){
  return sub.items.reduce((a, it) => a + budgetItemYearTotal(it), 0);
}
function budgetCatYearTotal(cat){
  return cat.subcategories.reduce((a, s) => a + budgetSubYearTotal(s), 0);
}
// Per-month display arrays for the budget editor's ledger table — computed
// straight from the draft's own category/subcategory objects (by reference,
// via budgetSubMonthly above) rather than by round-tripping through
// draftToBudgetsRaw/resolveBudgets/buildBudgetRollups, so two categories or
// subcategories that happen to share a name (e.g. both freshly added and
// still blank) never collide the way a name-keyed rollup would. Expense
// amounts are stored negative (spend) same as everywhere else in the app;
// flipped here to a positive "planned spend" magnitude for display, matching
// buildBudgetRollups' sign convention for every other ledger table.
function budgetSubDisplayMonthly(sub, kind){
  const raw = budgetSubMonthly(sub);
  return kind === 'expense' ? raw.map(v=>-v) : raw;
}
function budgetCatDisplayMonthly(cat, kind){
  const out = new Array(12).fill(0);
  cat.subcategories.forEach(sub => budgetSubDisplayMonthly(sub, kind).forEach((v,i)=>out[i]+=v));
  return out.map(v=>Math.round(v*100)/100);
}
function budgetGroupDisplayMonthly(list, kind){
  const out = new Array(12).fill(0);
  list.forEach(cat => budgetCatDisplayMonthly(cat, kind).forEach((v,i)=>out[i]+=v));
  return out.map(v=>Math.round(v*100)/100);
}
function draftAnnualTotals(draft){
  const incomeTotal = draft.income.reduce((a, c) => a + budgetCatYearTotal(c), 0);
  const expenseTotal = draft.expenses.reduce((a, c) => a + Math.abs(budgetCatYearTotal(c)), 0);
  return { incomeTotal, expenseTotal, net: incomeTotal - expenseTotal };
}
function updateBudgetRightSummary(){
  if (!budgetSummaryEls) return;
  const t = draftAnnualTotals(budgetDraft);
  budgetSummaryEls.income.textContent = fmt(t.incomeTotal);
  budgetSummaryEls.expenses.textContent = fmt(t.expenseTotal);
  budgetSummaryEls.net.textContent = fmtSigned(t.net);
  budgetSummaryEls.net.className = 'right-total-value num ' + signCls(t.net);
}

// Whether BUDGETS_RAW currently holds any real content — drives the
// Create-vs-Edit wording everywhere the budget-editor entry point appears
// (its own header title, and the status bar's launch button).
function budgetHasSavedContent(){
  return !!(Object.keys(BUDGETS_RAW.Expenses||{}).length || Object.keys(BUDGETS_RAW.Income||{}).length);
}

// Whether the in-progress draft still matches what it was on entering
// create/edit mode — drives both the Cancel button's confirm-skip and the
// "Apply changes" button's disabled state (see syncBudgetSaveButton).
function budgetDraftUnchanged(){
  return JSON.stringify(budgetDraft) === budgetDraftSnapshot;
}
// Keeps the "Apply changes" button disabled until the draft actually
// differs from its starting snapshot. Most mutations go through a full
// renderMid() (which rebuilds the button fresh via renderBudgetEditor), but
// a few keystroke-level edits patch the DOM directly to preserve focus —
// those call this explicitly instead.
function syncBudgetSaveButton(){
  if (budgetSaveBtnEl) budgetSaveBtnEl.disabled = budgetDraftUnchanged();
}
function enterBudgetEditor(){
  budgetDraft = budgetsRawToDraft(BUDGETS_RAW);
  budgetDraftSnapshot = JSON.stringify(budgetDraft);
  budgetEditMode = true;
  budgetOpenCats = new Set();
  budgetSelection = null;
  budgetSummaryEls = null;
  budgetRightSubTotalEl = null;
  searchQuery = '';
  searchField = 'all';
  // The status bar's Open/Change file inputs are disabled for the duration
  // of edit mode (renderStatusBar reads budgetEditMode directly), so no
  // manual enable/disable bookkeeping is needed here.
  renderAll();
}
function exitBudgetEditor(){
  budgetEditMode = false;
  budgetDraft = null;
  budgetDraftSnapshot = null;
  budgetSaveBtnEl = null;
  budgetSelection = null;
  budgetSummaryEls = null;
  budgetRightSubTotalEl = null;
}
function cancelBudgetEdit(){
  exitBudgetEditor();
  renderAll();
}
function saveBudgetEdit(){
  BUDGETS_RAW = draftToBudgetsRaw(budgetDraft);
  // Saving only commits the draft in-memory — the status bar's "(edited)"
  // badge and Export button (see renderStatusBar) are what tell the user
  // it still needs exporting to a file.
  budgetDirty = true;
  recomputeDerived();
  exitBudgetEditor();
  renderAll();
}

// Pulls category/subcategory averages out of a prior year's transaction
// CSV(s) and adds them as suggested "last year avg" line items — additive
// only, so it never removes or overwrites anything already in the draft.
function importLastYearCSVIntoDraft(files){
  try{
    const allRows = [];
    files.forEach(f => allRows.push(...parseFidelityCSV(f.text, f.name)));
    if (allRows.length === 0) throw new Error('No transaction rows found in the file(s) provided.');
    const agg = aggregate(allRows, files.map(f => f.name));

    const hasExistingData = budgetDraft.expenses.length > 0 || budgetDraft.income.length > 0;
    if (hasExistingData && !confirm(
      "This budget already has categories. Importing will add a suggested line item (last year's monthly average) to matching or new subcategories — it won't remove or overwrite anything you've already entered. Continue?"
    )) return;

    const findByName = (list, name) => list.find(x => x.name.trim().toLowerCase() === name.trim().toLowerCase());

    agg.categories.forEach(cat => {
      let draftCat = findByName(budgetDraft.expenses, cat.name);
      if (!draftCat){
        draftCat = { id: nextBudgetId(), name: cat.name, subcategories: [] };
        budgetDraft.expenses.push(draftCat);
      }
      cat.subcategories.forEach(sub => {
        let draftSub = findByName(draftCat.subcategories, sub.name);
        if (!draftSub){
          draftSub = { id: nextBudgetId(), name: sub.name, items: [] };
          draftCat.subcategories.push(draftSub);
        }
        const avgMonthly = Math.round(sub.yearly / 12);
        if (avgMonthly !== 0){
          draftSub.items.push({ id: nextBudgetId(), freq: 'monthly', amountType: 'monthly', linkedDescriptions: [], label: `${sub.name} (last year avg)`, amount: -avgMonthly });
        }
      });
      budgetOpenCats.add(draftCat.id);
    });

    agg.incomeSubcats.forEach(cat => {
      let draftCat = findByName(budgetDraft.income, cat.name);
      if (!draftCat){
        draftCat = { id: nextBudgetId(), name: cat.name, subcategories: [] };
        budgetDraft.income.push(draftCat);
      }
      cat.subcategories.forEach(sub => {
        let draftSub = findByName(draftCat.subcategories, sub.name);
        if (!draftSub){
          draftSub = { id: nextBudgetId(), name: sub.name, items: [] };
          draftCat.subcategories.push(draftSub);
        }
        const avgMonthly = Math.round(sub.yearly / 12);
        if (avgMonthly !== 0){
          draftSub.items.push({ id: nextBudgetId(), freq: 'monthly', amountType: 'monthly', linkedDescriptions: [], label: `${sub.name} (last year avg)`, amount: avgMonthly });
        }
      });
      budgetOpenCats.add(draftCat.id);
    });

    setIOStatus(`Imported starting values from ${files.map(f => f.name).join(', ')}.`, 'ok');
    renderMid();
    renderRight();
  } catch(err){
    setIOStatus('Could not parse CSV: ' + err.message, 'err');
  }
}

/* ============================================================
   STATE
   ============================================================ */
let DATA = emptyData();
let BUDGETS_RAW = emptyBudgets();
let BUDGETS = resolveBudgets(BUDGETS_RAW, DATA.year, DATA.currentMonthIndex, DATA.currentDay, DATA.transactions);
let ROLL = buildBudgetRollups(BUDGETS, DATA.categories, DATA.incomeSubcats);

// Budget file identity, for the status bar (see renderStatusBar). Loaded
// transaction filenames live on DATA.sourceFiles instead — transactions
// have no edit/export lifecycle of their own, so they need no equivalent
// of budgetDirty.
let budgetFileName = null;   // name of the last-loaded/last-exported budget JSON, or null if never loaded/exported
let budgetDirty = false;     // true once BUDGETS_RAW holds edits not yet exported to a file

let timeframe = 'year';      // 'year' | 0-11 (month index) | 'transactions'
let monthViewOrigin = 'year'; // timeframe to return to via the month view's back button
let pill = 'ytd';            // 'ytd' | 'projection' | 'plan'  (Year view only)
let openCats = new Set();
// Which of the Year/Month tables' Income/Spending groups are expanded,
// revealing their category rows. Both start open so the breakdown is
// visible right away; independent from openCats, which tracks individual
// category rows within an already-expanded group.
let openGroups = new Set(['income','expenses']);
let selectedSub = null;      // { kind:'expense'|'income', category, subcategory } | null — for income, category is the
                              // top-level income source and subcategory is a rolled-up transaction description
let searchQuery = '';
// Which field the Transactions tab's search box matches against — 'all'
// (the original concatenated-field behavior) or one specific column name,
// see SEARCH_FIELDS/filteredSearchTxns.
let searchField = 'all';
let txnSort = { key: 'date', dir: -1 }; // default: newest first
// Set by clicking a month's column in the Transactions chart (see
// renderTransactionsChart) — a transient, click-to-toggle filter (click the
// same month again and it clears) layered on top of whatever the search box
// already matches, rather than a persisted setting.
let txnMonthFilter = null; // month index (0-11) | null
// Same idea as txnMonthFilter above, but set by clicking a day's bar in the
// chart's Daily view instead of a month's column in Monthly — the two are
// mutually exclusive (setting one clears the other, see renderTransactionsChart's
// click handlers) since they're just the two chart views' own click-to-filter
// grain, not independent filters meant to combine.
let txnDayFilter = null; // 'YYYY-MM-DD' | null
// Transactions tab chart: monthly (bars for Income/Spend, same as always)
// or daily (every calendar day the data spans, always lines — see
// dailyTotalsFromRows/renderTransactionsChart). Persists across visits,
// same as chartRange below.
let txnChartView = 'monthly'; // 'monthly' | 'daily'

// Charts tab: which window renderYearNetChart plots — the whole year, or a
// 4-week window centered on today (see renderYearNetChart's chartRange
// handling). Persists across visits to the tab, same as the Year view's
// `pill` above.
let chartRange = 'year'; // 'year' | '4w'
// Charts tab: an optional user-entered cash balance, pinned to whatever
// day-of-year was "today" (the latest transaction's date) at the moment it
// was entered — lets renderYearNetChart re-baseline every series from
// "cumulative net since Jan 1" into an actual running cash balance (see its
// balanceOffset handling). null keeps the chart's original behavior, a
// cash-flow line starting from $0 on Jan 1.
let cashBalance = null; // { dayCount, amount } | null
// Whether the balance above (if any) is actually applied — a lightweight
// on/off switch separate from entering/removing it, so switching back to
// plain net cash flow for a look doesn't lose the entered value. Only
// meaningful while cashBalance is set.
let cashBalanceEnabled = true;

// Budget editor — a distinct "mode" (like search) that takes over the mid
// and right panels. See the BUDGET EDITOR section below.
let budgetEditMode = false;
let budgetDraft = null;      // { expenses:[{id,name,subcategories:[{id,name,items:[{id,freq,label,amount}]}]}], income:[{id,name,subcategories:[...]}] }
let budgetDraftSnapshot = null;  // JSON.stringify(budgetDraft) as of enterBudgetEditor — lets
                                  // Cancel (see renderBudgetEditor) tell whether anything's
                                  // actually changed since, and skip the confirm if not.
let budgetSaveBtnEl = null;      // live reference to the editor's "Apply changes" button,
                                  // so keystroke-only edits that skip a full renderMid() (see
                                  // the name-input handlers in renderBudgetTable) can still
                                  // keep its disabled state in sync via syncBudgetSaveButton().
let budgetOpenCats = new Set();  // open category ids, editor-local (separate from openCats)
let budgetFocusPending = null;   // { catId } — after Enter commits a pending category or
                                  // subcategory row (see buildPendingCatRow/buildGroup),
                                  // focus that category's own pending-subcategory row on
                                  // the next render: naming a category flows straight into
                                  // naming its first subcategory, and committing a
                                  // subcategory flows straight into naming the next one —
                                  // either way, rapid sequential entry never needs a click
let budgetSummaryEls = null;     // right-panel live-total <span> refs while editing, when nothing is selected
let budgetSelection = null;      // { kind:'expense'|'income', catId, subId } | null — the subcategory (if any)
                                  // currently selected in the editor's table, shown/edited in the right panel
let budgetRightSubTotalEl = null; // right-panel live-total <span> ref for the selected subcategory

// Right panel starts collapsed to a slim rail (see .right.collapsed in
// styles.css) and auto-expands whenever renderRight sees the *selected*
// subcategory change to a new one (tracked as a string key in
// rightPanelLastSelectionKey) — not on every render — so a manual collapse
// sticks until the user actually picks a different subcategory.
let rightPanelCollapsed = true;
let rightPanelLastSelectionKey = null;

/* ============================================================
   HELPERS
   ============================================================ */
// User-facing display settings. showDollarSign defaults to off; a future
// settings UI can flip this at runtime (and re-render) to turn it back on.
const SETTINGS = {
  showDollarSign: false,
};
const fmt = (n) => {
  const v = Math.round(n);
  if (v === 0) return '–';
  const s = Math.abs(v).toLocaleString('en-US');
  const currency = SETTINGS.showDollarSign ? '$' : '';
  return (v < 0 ? '-' + currency : currency) + s;
};
const fmtSigned = (n) => {
  const v = Math.round(n);
  if (v === 0) return '–';
  const s = Math.abs(v).toLocaleString('en-US');
  return (v < 0 ? '-' : '+') + s;
};
const signCls = (n) => n < 0 ? 'neg' : (n > 0 ? 'pos' : '');
// Abbreviated tick format for a chart's y-axis gridlines specifically
// (7,000 -> "7K", 1,250,000 -> "1.25M") — everything else in the app
// (table cells, direct bar/line value labels, tooltips) keeps fmt()'s full
// comma-grouped form; an axis can show several of these stacked close
// together, where the short form matters more than exact precision.
const fmtAxis = (n) => {
  const v = Math.round(n);
  if (v === 0) return '–';
  const abs = Math.abs(v);
  const sign = v < 0 ? '-' : '';
  const currency = SETTINGS.showDollarSign ? '$' : '';
  // "7.00" -> "7", "9.50" -> "9.5", "105.50" -> "105.5" — only as many
  // decimal places as the abbreviated value actually needs.
  const trim = (num) => num.toFixed(2).replace(/\.?0+$/, '');
  if (abs < 1000) return sign + currency + abs;
  if (abs < 1000000) return sign + currency + trim(abs/1000) + 'K';
  return sign + currency + trim(abs/1000000) + 'M';
};

function monthName(i){ return MONTHS[i]; }
function monthFullName(i){ return MONTHS_FULL[i]; }

function findCategory(name){ return DATA.categories.find(c=>c.name===name); }
function findSubcategory(catName, subName){
  const c = findCategory(catName);
  return c ? c.subcategories.find(s=>s.name===subName) : null;
}
function findIncomeCat(name){ return DATA.incomeSubcats.find(c=>c.name===name); }
function findIncomeSub(catName, subName){
  const c = findIncomeCat(catName);
  return c ? c.subcategories.find(s=>s.name===subName) : null;
}

// DATA.categories/incomeSubcats only contain rows seen in a loaded CSV — a
// category that only exists in the budget (e.g. set up before this year's
// transactions have been imported) wouldn't otherwise appear anywhere in
// the ledger table, only in the card totals. These merge in any
// budget-only category/subcategory as an all-zero-actual row, so a
// freshly-created budget is visible immediately, before any CSV is loaded.
function mergedExpenseCategories(){
  const result = DATA.categories.map(cat=>({
    name: cat.name,
    monthly: cat.monthly,
    subcategories: cat.subcategories.map(s=>({ name: s.name, monthly: s.monthly })),
  }));
  const byName = new Map(result.map(c=>[c.name, c]));
  Object.entries(BUDGETS.expenses||{}).forEach(([catName, subs])=>{
    let cat = byName.get(catName);
    if (!cat){
      cat = { name: catName, monthly: new Array(12).fill(0), subcategories: [] };
      byName.set(catName, cat);
      result.push(cat);
    }
    const subByName = new Map(cat.subcategories.map(s=>[s.name, s]));
    Object.keys(subs||{}).forEach(subName=>{
      if (!subByName.has(subName)){
        const sub = { name: subName, monthly: new Array(12).fill(0) };
        cat.subcategories.push(sub);
        subByName.set(subName, sub);
      }
    });
  });
  return result;
}
// Every income budget slot (Category/Subcategory pair) that has at least
// one linked description, plus — per category — the full union of
// descriptions claimed by ANY of its slots. A linked description no longer
// gets its own separate row in the ledger (see mergedIncomeSubcats); its
// actual dollars surface on its linked item's own subcategory row instead
// (see incomeActualMonthlyForDescriptions), and its individual
// transactions on that row's own drill-down (see getSelectedTxns).
function incomeLinkedSlots(){
  const bySlot = new Map(); // "cat||sub" -> Set(description)
  const byCategory = new Map(); // cat -> Set(description)
  Object.entries(BUDGETS.income || {}).forEach(([catName, subs])=>{
    Object.entries(subs || {}).forEach(([subName, subData])=>{
      const set = new Set();
      (subData.items||[]).forEach(it=>(it.linkedDescriptions||[]).forEach(d=>set.add(d)));
      if (!set.size) return;
      bySlot.set(catName+'||'+subName, set);
      if (!byCategory.has(catName)) byCategory.set(catName, new Set());
      set.forEach(d=>byCategory.get(catName).add(d));
    });
  });
  return { bySlot, byCategory };
}

// Sums actual Income transactions under `catName` whose description is one
// of `descriptions`, per month — the ledger's substitute for a linked
// income subcategory row's own actual, since its Subcategory (unlike an
// expense subcategory) has no real transaction-side field to match on
// directly (see distinctDescriptionsFor).
function incomeActualMonthlyForDescriptions(catName, descriptions){
  const arr = new Array(12).fill(0);
  if (!descriptions || !descriptions.size) return arr;
  DATA.transactions.forEach(t=>{
    if (t.type==='Income' && t.subcategory===catName && descriptions.has(t.description)) arr[t.month] += t.amount;
  });
  return arr.map(v=>Math.round(v*100)/100);
}

function mergedIncomeSubcats(){
  const { bySlot, byCategory } = incomeLinkedSlots();
  const result = DATA.incomeSubcats.map(cat=>{
    const linkedHere = byCategory.get(cat.name);
    return {
      name: cat.name,
      monthly: cat.monthly,
      // A description claimed by some income item's link no longer gets
      // its own row here — its actual dollars surface on that item's own
      // subcategory row instead, added back in below.
      subcategories: cat.subcategories
        .filter(s=>!(linkedHere && linkedHere.has(s.name)))
        .map(s=>({ name: s.name, monthly: s.monthly })),
    };
  });
  const byName = new Map(result.map(c=>[c.name, c]));
  Object.entries(BUDGETS.income||{}).forEach(([catName, subs])=>{
    let cat = byName.get(catName);
    if (!cat){
      cat = { name: catName, monthly: new Array(12).fill(0), subcategories: [] };
      byName.set(catName, cat);
      result.push(cat);
    }
    const subByName = new Map(cat.subcategories.map(s=>[s.name, s]));
    Object.keys(subs||{}).forEach(subName=>{
      const linkedDescs = bySlot.get(catName+'||'+subName);
      if (linkedDescs){
        // This row's actual always comes from its linked descriptions —
        // even if a same-named real description also happens to exist —
        // since the link is the source of truth once it's set.
        const sub = { name: subName, monthly: incomeActualMonthlyForDescriptions(catName, linkedDescs) };
        if (subByName.has(subName)){
          cat.subcategories = cat.subcategories.map(s=>s.name===subName ? sub : s);
        } else {
          cat.subcategories.push(sub);
        }
        subByName.set(subName, sub);
      } else if (!subByName.has(subName)){
        const sub = { name: subName, monthly: new Array(12).fill(0) };
        cat.subcategories.push(sub);
        subByName.set(subName, sub);
      }
    });
  });
  return result;
}

/* ============================================================
   LEFT PANEL — timeframe list
   ============================================================ */
function annualPlanNet(){
  return ROLL.incomeTotalMonthly.reduce((a,b)=>a+b,0) - ROLL.expenseTotalMonthly.reduce((a,b)=>a+b,0);
}
function monthPlanNet(mi){
  return ROLL.incomeTotalMonthly[mi] - ROLL.expenseTotalMonthly[mi];
}

function renderLeftNav(){
  const wrap = document.getElementById('tfList');
  wrap.innerHTML = '';

  // The Budget tab stays selected while viewing a month, too — a month
  // view is reached from (and its back button returns to) the Budget tab,
  // so it reads as a drill-down within Budget rather than a separate page.
  // The budget editor is its own view, entered from the status bar rather
  // than a nav tab, so neither tab is shown active while it's open — even
  // though it's launched without touching `timeframe`.
  wrap.appendChild(navItem('Budget', 'year', !budgetEditMode && (timeframe === 'year' || typeof timeframe === 'number'), 'icons/budget-nav.svg'));
  wrap.appendChild(navItem('Transactions', 'transactions', !budgetEditMode && timeframe === 'transactions', 'icons/search.svg'));
  wrap.appendChild(navItem('Charts', 'charts', !budgetEditMode && timeframe === 'charts', 'icons/chart-nav.svg'));

  // Individual month tabs used to live here, each showing that month's net
  // value (via monthPlanNet/DATA.net) — a month view is now reached by
  // clicking that month's column header in the Year table instead, and the
  // remaining left-nav tabs no longer show a net dollar figure at all.
  // monthPlanNet is kept for that per-month net figure, since it'll be
  // needed again once the month view (or its header) surfaces it elsewhere.
}
function navItem(label, key, isActive, iconSrc){
  const div = document.createElement('div');
  div.className = 'tf-item' + ((isActive ?? timeframe===key) ? ' active' : '');
  const icon = iconSrc ? `<img class="tf-icon" src="${iconSrc}" alt="">` : '';
  div.innerHTML = `${icon}<span class="tf-label">${label}</span>`;
  div.addEventListener('click', ()=>{
    timeframe = key;
    // The transactions filter is local to that tab — leaving it resets the
    // filter so Transactions is back to showing everything next time.
    searchQuery = '';
    searchField = 'all';
    txnMonthFilter = null;
    txnDayFilter = null;
    renderAll();
  });
  return div;
}

/* ============================================================
   MIDDLE PANEL
   ============================================================ */
// Wraps a wide element (e.g. a table) in its own horizontally-scrolling
// container, so it can overflow without dragging the panel's sticky
// header along with it (the header lives outside this wrapper).
function wrapScroll(el){
  const wrap = document.createElement('div');
  wrap.className = 'table-scroll';
  wrap.appendChild(el);
  return wrap;
}

// opts.resetScroll: renderMid() rebuilds the table (and its .table-scroll
// wrapper) from scratch on every call, which would otherwise always reset
// scroll position to the top — fine for an actual page change (a new
// timeframe/tab/mode, always routed through renderAll(), which passes
// resetScroll:true), but wrong for an in-place update that should leave
// you exactly where you were (selecting/expanding a row, editing a budget
// item, deleting a category, ...) — every OTHER caller of renderMid()
// preserves scroll by default.
function renderMid(opts){
  const preserveScroll = !(opts && opts.resetScroll);
  const mid = document.getElementById('midPanel');
  let savedScrollTop = 0, savedScrollLeft = 0;
  if (preserveScroll){
    const prevScroll = mid.querySelector('.table-scroll');
    if (prevScroll){ savedScrollTop = prevScroll.scrollTop; savedScrollLeft = prevScroll.scrollLeft; }
  }
  // Applying scrollTop/scrollLeft only needs layout (which the browser
  // computes synchronously on demand), not an actual painted frame, so
  // this runs synchronously right before each of this function's exit
  // points below rather than being deferred — no flash of "scrolled to
  // top" first, and no dependency on a rAF callback actually getting
  // scheduled (e.g. while the tab is backgrounded).
  function restoreScroll(){
    if (!savedScrollTop && !savedScrollLeft) return;
    const ts = mid.querySelector('.table-scroll');
    if (ts){ ts.scrollTop = savedScrollTop; ts.scrollLeft = savedScrollLeft; }
  }
  mid.innerHTML = '';

  if (budgetEditMode){
    renderBudgetEditor(mid);
    if (budgetFocusPending){
      const catId = budgetFocusPending.catId;
      budgetFocusPending = null;
      // The row Enter just committed is gone from the DOM (rebuilt as a
      // real category/subcategory row further up the list) — what we want
      // focus on is that category's pending-subcategory row, always blank,
      // so a plain focus() is enough (nothing to position a cursor
      // within).
      const el = mid.querySelector(`tr.sub-row.pending[data-cat-id="${catId}"] .budget-name-input`);
      if (el) el.focus();
    }
    restoreScroll();
    return;
  }

  if (timeframe === 'transactions'){
    renderTransactionsPage(mid);
    restoreScroll();
    return;
  }

  if (timeframe === 'charts'){
    renderChartsPage(mid);
    restoreScroll();
    return;
  }

  const body = document.createElement('div');
  body.className = 'mid-body';

  if (timeframe === 'year'){
    const bar = document.createElement('div');
    bar.className = 'mid-title year-toolbar';
    const left = document.createElement('div');
    left.className = 'year-toolbar-left';
    const yearLabel = document.createElement('span');
    // DATA.year is derived from the loaded CSV (the year with the most
    // transactions) — for now every transaction is assumed to fall in the
    // same year, so this is just that year. Once multi-year data is
    // supported this title will need to reflect that instead.
    yearLabel.textContent = String(DATA.year);
    left.appendChild(yearLabel);
    left.appendChild(renderPills());
    bar.appendChild(left);
    mid.appendChild(bar);
    // No summary cards here — the Net/Income/Spending rows built into the
    // table below (see renderYearTable) replace them.
    body.appendChild(wrapScroll(renderYearTable()));
  } else {
    const bar = document.createElement('div');
    bar.className = 'mid-title month-toolbar';

    const left = document.createElement('div');
    left.className = 'month-toolbar-left';
    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.className = 'back-btn';
    backBtn.title = 'Back to Budget';
    backBtn.innerHTML = `<img src="icons/chevron-left.svg" alt="Back to Budget">`;
    // Always returns to whatever view the month was opened from — prev/next
    // month navigation below only ever changes timeframe, never
    // monthViewOrigin, so this keeps working the same regardless of how
    // many months the user has stepped through.
    backBtn.addEventListener('click', ()=>{
      timeframe = monthViewOrigin;
      renderAll();
    });
    left.appendChild(backBtn);
    const titleText = document.createElement('span');
    titleText.textContent = `${monthFullName(timeframe)} ${DATA.year}`;
    left.appendChild(titleText);
    bar.appendChild(left);

    const nav = document.createElement('div');
    nav.className = 'month-toolbar-nav';
    const prevBtn = document.createElement('button');
    prevBtn.type = 'button';
    prevBtn.className = 'back-btn';
    prevBtn.title = 'Previous month';
    prevBtn.innerHTML = `<img src="icons/chevron-left.svg" alt="Previous month">`;
    prevBtn.disabled = timeframe === 0;
    prevBtn.addEventListener('click', ()=>{
      timeframe = timeframe - 1;
      renderAll();
    });
    const nextBtn = document.createElement('button');
    nextBtn.type = 'button';
    nextBtn.className = 'back-btn';
    nextBtn.title = 'Next month';
    nextBtn.innerHTML = `<img src="icons/chevron-right.svg" alt="Next month">`;
    nextBtn.disabled = timeframe === 11;
    nextBtn.addEventListener('click', ()=>{
      timeframe = timeframe + 1;
      renderAll();
    });
    nav.appendChild(prevBtn);
    nav.appendChild(nextBtn);

    const right = document.createElement('div');
    right.className = 'month-toolbar-right';
    right.appendChild(nav);
    bar.appendChild(right);

    mid.appendChild(bar);
    // No summary cards here — same as the Year view, the Net/Income/
    // Spending rows built into the table below replace them.
    body.appendChild(wrapScroll(renderMonthTable()));
  }
  mid.appendChild(body);
  restoreScroll();
}

function renderPills(){
  const wrap = document.createElement('div');
  wrap.className = 'pills';
  [['ytd','YTD'],['projection','Forecast'],['plan','Budget']].forEach(([key,label])=>{
    const b = document.createElement('button');
    b.className = 'pill' + (pill===key?' active':'');
    b.textContent = label;
    // renderMid() directly (not renderAll()) — switching YTD/Forecast/
    // Budget is an in-place update of the same table's numbers, not a
    // page change, so it should leave scroll position alone the same way
    // selecting/expanding a row does (see renderMid's resetScroll comment).
    b.addEventListener('click', ()=>{ pill = key; renderMid(); renderRight(); });
    wrap.appendChild(b);
  });
  return wrap;
}

/* ---- Blended (Projection) monthly value for a subcategory ---- */
// Past months use actual, future months use plan, same as always. The
// current month is the only special case, and — unlike before — no
// comparison happens here anymore: flatCmi already IS the resolved
// forecast for that month (each linked item's own matched-actual-vs-
// planned spending cap, plus the unlinked pool's whichever's-bigger — see
// resolveBudgets), and perDiemRemainingCmi is the always-additive per diem
// remainder, so the current month's value is just their sum. Both default
// to budgetMonthly's own current-month value / 0 so callers that don't
// have the split handy (there currently are none) still get a sane value.
function projectedMonthly(actualMonthly, budgetMonthly, flatCmi, perDiemRemainingCmi){
  const cmi = DATA.currentMonthIndex;
  const out = new Array(12).fill(0);
  for (let i=0;i<12;i++){
    if (cmi === null){ out[i] = budgetMonthly[i]; continue; }
    if (i < cmi) out[i] = actualMonthly[i];
    else if (i === cmi){
      const flatResolved = flatCmi != null ? flatCmi : budgetMonthly[i];
      const remaining = perDiemRemainingCmi || 0;
      out[i] = Math.round((flatResolved + remaining)*100)/100;
    }
    else out[i] = budgetMonthly[i];
  }
  return out;
}

// A blank spacer row between a grouped ledger table's Net/Income/Spending
// sections — wider than the table's normal row-to-row border-spacing, to
// read as a section break rather than just another row. colspan must match
// the table's column count (14 for the Year table, 4 for the Month table).
function groupGapRow(colspan){
  const tr = document.createElement('tr');
  tr.className = 'group-gap';
  tr.innerHTML = `<td colspan="${colspan}"></td>`;
  return tr;
}
function emptyGroupRow(message, colspan){
  const tr = document.createElement('tr');
  tr.className = 'empty-cat-row';
  tr.innerHTML = `<td colspan="${colspan}" class="empty-table">${message}</td>`;
  return tr;
}

/* ---- Year table ---- */
function renderYearTable(){
  const table = document.createElement('table');
  table.className = 'ledger ledger-year ledger-grouped';
  const thead = document.createElement('thead');
  // Each month header is the entry point into that month's Plan/Actual/
  // Difference view — the individual month tabs that used to live in the
  // left nav were removed in favor of clicking the column here.
  thead.innerHTML = `<tr><th></th>${MONTHS.map((m,i)=>`<th class="month-link" data-month="${i}">${m}</th>`).join('')}<th>Total</th></tr>`;
  thead.querySelectorAll('th.month-link').forEach(th=>{
    th.addEventListener('click', ()=>{
      monthViewOrigin = timeframe;
      timeframe = Number(th.dataset.month);
      renderAll();
    });
  });
  table.appendChild(thead);
  const tbody = document.createElement('tbody');
  table.appendChild(tbody);
  const plannedMask = plannedMonthMask();
  const noDash = new Array(12).fill(false);
  const numCell = (v, i, dashMask) => `<td class="num${plannedMask[i]?' planned':''}">${dashMask[i]?'<span class="dash">–</span>':fmt(v)}</td>`;

  // Income and Spending render as two collapsible groups within the same
  // table (rather than the old Income/Expenses tab-switched single table),
  // topped by a non-interactive Net row summarizing both. Group totals are
  // needed for Net regardless of whether a group is currently expanded, so
  // buildGroup always computes them and only builds the detail <tr>s when
  // open — see buildGroup below.
  function buildGroup(kind, categories, catBudgetMonthly, subBudgetMonthly, cmiSplit, isOpen){
    const monthTotals = new Array(12).fill(0);
    let grandTotal = 0;
    const rows = [];
    categories.forEach(cat=>{
      const { values, dashMask } = yearRowValues(
        cat.monthly, catBudgetMonthly[cat.name] || new Array(12).fill(0),
        cmiSplit.catFlat[cat.name], cmiSplit.catPerDiem[cat.name]
      );
      values.forEach((v,i)=>monthTotals[i]+=v);
      const total = values.reduce((a,b)=>a+b,0);
      grandTotal += total;
      if (!isOpen) return;

      const isCatOpen = openCats.has(cat.name);
      const hasSelectedSub = !isCatOpen && selectedSub && selectedSub.kind===kind && selectedSub.category===cat.name;
      const tr = document.createElement('tr');
      tr.className = 'cat-row nested' + (hasSelectedSub?' has-selection':'');
      tr.innerHTML = `<td><span class="catname"><span class="arrow${isCatOpen?' open':''}"><img src="icons/chevron-right.svg" alt=""></span><span class="cell-label">${cat.name}</span></span></td>` +
        values.map((v,i)=>numCell(v,i,dashMask)).join('') +
        `<td class="num">${fmt(total)}</td>`;
      tr.addEventListener('click', ()=>{
        if (openCats.has(cat.name)) openCats.delete(cat.name); else openCats.add(cat.name);
        renderMid();
      });
      rows.push(tr);

      cat.subcategories.forEach(sub=>{
        const key = cat.name+'||'+sub.name;
        const subBudget = subBudgetMonthly[key] || new Array(12).fill(0);
        const { values: subVals, dashMask: subDash } = yearRowValues(
          sub.monthly, subBudget, cmiSplit.subFlat[key], cmiSplit.subPerDiem[key]
        );
        const subTotal = subVals.reduce((a,b)=>a+b,0);
        const isSel = selectedSub && selectedSub.kind===kind && selectedSub.category===cat.name && selectedSub.subcategory===sub.name;
        const sr = document.createElement('tr');
        sr.className = 'sub-row' + (isCatOpen?' open':'') + (isSel?' selected':'');
        sr.innerHTML = `<td><span class="cell-label">${sub.name}</span></td>` +
          subVals.map((v,i)=>numCell(v,i,subDash)).join('') +
          `<td class="num">${fmt(subTotal)}</td>`;
        sr.addEventListener('click', (e)=>{
          e.stopPropagation();
          selectSub({ kind, category: cat.name, subcategory: sub.name });
        });
        rows.push(sr);
      });
    });
    return { monthTotals, grandTotal, rows };
  }

  const incomeGroup = buildGroup('income', mergedIncomeSubcats(), ROLL.incomeCategoryMonthly, ROLL.incomeSubMonthly, {
    catFlat: ROLL.incomeCategoryFlatCmi, catPerDiem: ROLL.incomeCategoryPerDiemRemainingCmi,
    subFlat: ROLL.incomeSubFlatCmi, subPerDiem: ROLL.incomeSubPerDiemRemainingCmi,
  }, openGroups.has('income'));
  const spendingGroup = buildGroup('expense', mergedExpenseCategories(), ROLL.expenseCategoryMonthly, ROLL.expenseSubMonthly, {
    catFlat: ROLL.expenseCategoryFlatCmi, catPerDiem: ROLL.expenseCategoryPerDiemRemainingCmi,
    subFlat: ROLL.expenseSubFlatCmi, subPerDiem: ROLL.expenseSubPerDiemRemainingCmi,
  }, openGroups.has('expenses'));

  // Net row — derived from both groups' totals, always visible regardless
  // of which (if either) group is expanded; not collapsible or selectable.
  const netMonthTotals = incomeGroup.monthTotals.map((v,i)=>v - spendingGroup.monthTotals[i]);
  const netGrandTotal = incomeGroup.grandTotal - spendingGroup.grandTotal;
  const netCell = (v, i) => `<td class="num${plannedMask[i]?' planned':' '+signCls(v)}">${fmt(v)}</td>`;
  const netRow = document.createElement('tr');
  netRow.className = 'net-row';
  // First cell reuses the exact .catname/.arrow/.cell-label structure the
  // Income/Spending rows use (arrow permanently collapsed via CSS, never
  // interactive) so "Net" lands in precisely the same spot their label
  // sits at rest, keeping every column aligned across all three rows.
  netRow.innerHTML = `<td><span class="catname"><span class="arrow"><img src="icons/chevron-right.svg" alt=""></span><span class="cell-label">Net</span></span></td>` +
    netMonthTotals.map((v,i)=>netCell(v,i)).join('') +
    `<td class="num ${signCls(netGrandTotal)}">${fmt(netGrandTotal)}</td>`;
  tbody.appendChild(netRow);
  tbody.appendChild(groupGapRow(14));

  // Group header row — bold summary line for Income or Spending, with a
  // chevron that only shows on hover (see .group-row CSS) since — unlike
  // a category row's chevron — it isn't the row's primary content.
  function groupHeaderRow(kind, label, group, totalColorClass){
    const isOpen = openGroups.has(kind);
    const tr = document.createElement('tr');
    tr.className = 'group-row' + (isOpen?' open':'');
    tr.innerHTML = `<td><span class="catname"><span class="arrow${isOpen?' open':''}"><img src="icons/chevron-right.svg" alt=""></span><span class="cell-label">${label}</span></span></td>` +
      group.monthTotals.map((v,i)=>numCell(v,i,noDash)).join('') +
      `<td class="num ${totalColorClass}">${fmt(group.grandTotal)}</td>`;
    tr.addEventListener('click', ()=>{
      if (openGroups.has(kind)) openGroups.delete(kind); else openGroups.add(kind);
      renderMid();
    });
    return tr;
  }

  tbody.appendChild(groupHeaderRow('income', 'Income', incomeGroup, 'group-total-income'));
  if (openGroups.has('income')){
    if (incomeGroup.rows.length === 0){
      tbody.appendChild(emptyGroupRow('No income categories loaded yet.', 14));
    } else {
      incomeGroup.rows.forEach(row=>tbody.appendChild(row));
    }
  }
  tbody.appendChild(groupGapRow(14));

  tbody.appendChild(groupHeaderRow('expenses', 'Spending', spendingGroup, 'group-total-spending'));
  if (openGroups.has('expenses')){
    if (spendingGroup.rows.length === 0){
      tbody.appendChild(emptyGroupRow('No expense categories loaded yet.', 14));
    } else {
      spendingGroup.rows.forEach(row=>tbody.appendChild(row));
    }
  }

  return table;
}

// Which of the 12 months are showing a planned (budget) rather than actual
// value for the current pill — Plan: always; Projection: any month after
// the current one (or every month, if there's no "current month" to speak
// of yet); YTD: never. Same for every row, so callers compute it once.
function plannedMonthMask(){
  if (pill === 'plan') return new Array(12).fill(true);
  if (pill === 'projection'){
    const cmi = DATA.currentMonthIndex;
    return new Array(12).fill(false).map((_,i)=> cmi===null ? true : i>cmi);
  }
  return new Array(12).fill(false);
}

// Resolves the 12 display values + a dash-mask for a row, based on the active pill.
function yearRowValues(actualMonthly, budgetMonthly, flatCmi, perDiemRemainingCmi){
  if (pill === 'plan'){
    return { values: budgetMonthly, dashMask: new Array(12).fill(false) };
  }
  if (pill === 'projection'){
    return { values: projectedMonthly(actualMonthly, budgetMonthly, flatCmi, perDiemRemainingCmi), dashMask: new Array(12).fill(false) };
  }
  // ytd
  const values = actualMonthly.slice();
  const dashMask = new Array(12).fill(false).map((_,i)=>!DATA.monthsPresent.includes(i));
  return { values, dashMask };
}

/* ---- Month table (Plan / Actual / Difference) ---- */
function renderMonthTable(){
  const mi = timeframe;
  const cmi = DATA.currentMonthIndex;
  // Forecasted only means anything for the month actually in progress —
  // every other month is either fully actual already (past) or hasn't
  // started (future, where "forecast" is just the plan) — so the column
  // only appears here, never in a past/future month's drill-down.
  const isCurrentMonth = mi === cmi;
  // A future month's Actual is always empty (nothing has happened yet), so
  // its "difference" from Budget would just restate -Budget for every row
  // — not a real difference, so the whole column is dropped rather than
  // showing that. A past month keeps it (Actual is real there); so does
  // the current month, alongside Forecasted's own.
  const isFutureMonth = cmi !== null && mi > cmi;
  const showDiff = !isFutureMonth;
  // No standalone "Difference" header anymore — each of Actual/Forecasted
  // carries its own difference-from-Budget as a muted "(+/-N)" right after
  // its own value, in an unlabeled column of its own (see .num-diff-col)
  // rather than merged into the same cell — a real adjacent column is what
  // lets every row's Actual (and every row's Forecasted) values themselves
  // stay right-aligned with each other, independent of how wide each row's
  // parenthesized diff happens to be. Column count is label + Budget +
  // Actual (+ its diff, unless a future month) (+ Forecasted + its diff,
  // current month only).
  const colCount = isCurrentMonth ? 6 : (showDiff ? 4 : 3);
  const table = document.createElement('table');
  table.className = 'ledger ledger-month ledger-grouped';
  const thead = document.createElement('thead');
  // .num-value on the Actual/Forecasted headers themselves (not just the
  // body cells) — it's what drops the column's right padding, so header
  // text and column values share the exact same right edge instead of the
  // header sitting the normal 12px further left.
  thead.innerHTML = `<tr><th></th><th>Budget</th><th class="num-value">Actual</th>${showDiff?'<th></th>':''}${isCurrentMonth?'<th class="num-value">Forecasted</th><th></th>':''}</tr>`;
  table.appendChild(thead);
  const tbody = document.createElement('tbody');
  table.appendChild(tbody);

  // value formatted with its own difference-from-planVal as a separate,
  // unlabeled, tightly-spaced column right after it (e.g. "530" | "(-65)")
  // — mainClass colors the value itself (e.g. Net's signCls); the diff
  // column always stays muted regardless. No difference (this column's own
  // value equals planVal) renders as a blank cell rather than a "(–)"
  // nobody needs to see — deliberately not distinguishing a genuine exact
  // match from a row with nothing going on this month; both blank. A
  // future month (showDiff false) skips the diff cell entirely — see
  // isFutureMonth above.
  const numDiffCell = (value, planVal, mainClass) => {
    const cls = mainClass ? ` ${mainClass}` : '';
    if (!showDiff) return `<td class="num num-value${cls}">${fmt(value)}</td>`;
    const diffText = Math.round(value-planVal) === 0 ? '' : `(${fmtSigned(value-planVal)})`;
    return `<td class="num num-value${cls}">${fmt(value)}</td><td class="num num-diff-col">${diffText}</td>`;
  };
  const forecastCell = (v, planVal, mainClass) => isCurrentMonth ? numDiffCell(v, planVal, mainClass) : '';
  function rowHTML(name, actual, planVal, forecast, indent){
    return `<td${indent?' style="padding-left:30px"':''}><span class="cell-label">${name}</span></td>` +
      `<td class="num">${fmt(planVal)}</td>` +
      numDiffCell(actual, planVal) +
      forecastCell(forecast, planVal);
  }

  // Same Net/Income/Spending grouped format as the Year table (see
  // renderYearTable), just with Plan/Actual/[Forecasted] columns instead
  // of 12 months + Total. Both groups always render (no more activeTab-
  // driven single-table switch), topped by a non-interactive Net row.
  // cmiSplit mirrors the Year table's own (catFlat/catPerDiem/subFlat/
  // subPerDiem, see resolveBudgets) — only read when isCurrentMonth, so
  // callers outside that month can skip it.
  function buildGroup(kind, categories, catBudgetMonthly, subBudgetMonthly, cmiSplit, isOpen){
    let totActual = 0, totPlan = 0, totForecast = 0;
    const rows = [];
    categories.forEach(cat=>{
      const actual = cat.monthly[mi] || 0;
      const planVal = (catBudgetMonthly[cat.name]||[])[mi] || 0;
      const forecast = isCurrentMonth ? (cmiSplit.catFlat[cat.name]||0) + (cmiSplit.catPerDiem[cat.name]||0) : 0;
      totActual += actual; totPlan += planVal; totForecast += forecast;
      if (!isOpen) return;

      const isCatOpen = openCats.has(cat.name);
      const hasSelectedSub = !isCatOpen && selectedSub && selectedSub.kind===kind && selectedSub.category===cat.name;
      const tr = document.createElement('tr');
      tr.className = 'cat-row' + (hasSelectedSub?' has-selection':'');
      tr.innerHTML = `<td><span class="catname"><span class="arrow${isCatOpen?' open':''}"><img src="icons/chevron-right.svg" alt=""></span><span class="cell-label">${cat.name}</span></span></td>` +
        `<td class="num">${fmt(planVal)}</td>` +
        numDiffCell(actual, planVal) +
        forecastCell(forecast, planVal);
      tr.addEventListener('click', ()=>{
        if (openCats.has(cat.name)) openCats.delete(cat.name); else openCats.add(cat.name);
        renderMid();
      });
      rows.push(tr);

      cat.subcategories.forEach(sub=>{
        const key = cat.name+'||'+sub.name;
        const subActual = sub.monthly[mi] || 0;
        const subPlan = (subBudgetMonthly[key]||[])[mi] || 0;
        const subForecast = isCurrentMonth ? (cmiSplit.subFlat[key]||0) + (cmiSplit.subPerDiem[key]||0) : 0;
        const isSel = selectedSub && selectedSub.kind===kind && selectedSub.category===cat.name && selectedSub.subcategory===sub.name;
        const sr = document.createElement('tr');
        sr.className = 'sub-row' + (isCatOpen?' open':'') + (isSel?' selected':'');
        sr.innerHTML = rowHTML(sub.name, subActual, subPlan, subForecast, true);
        sr.addEventListener('click', (e)=>{
          e.stopPropagation();
          selectSub({ kind, category: cat.name, subcategory: sub.name });
        });
        rows.push(sr);
      });
    });
    return { totActual, totPlan, totForecast, rows };
  }

  const incomeGroup = buildGroup('income', mergedIncomeSubcats(), ROLL.incomeCategoryMonthly, ROLL.incomeSubMonthly, {
    catFlat: ROLL.incomeCategoryFlatCmi, catPerDiem: ROLL.incomeCategoryPerDiemRemainingCmi,
    subFlat: ROLL.incomeSubFlatCmi, subPerDiem: ROLL.incomeSubPerDiemRemainingCmi,
  }, openGroups.has('income'));
  const spendingGroup = buildGroup('expense', mergedExpenseCategories(), ROLL.expenseCategoryMonthly, ROLL.expenseSubMonthly, {
    catFlat: ROLL.expenseCategoryFlatCmi, catPerDiem: ROLL.expenseCategoryPerDiemRemainingCmi,
    subFlat: ROLL.expenseSubFlatCmi, subPerDiem: ROLL.expenseSubPerDiemRemainingCmi,
  }, openGroups.has('expenses'));

  // Net row — derived from both groups' totals, always visible regardless
  // of which (if either) group is expanded; not collapsible or selectable.
  const netActual = incomeGroup.totActual - spendingGroup.totActual;
  const netPlan = incomeGroup.totPlan - spendingGroup.totPlan;
  const netForecast = incomeGroup.totForecast - spendingGroup.totForecast;
  const netRow = document.createElement('tr');
  netRow.className = 'net-row';
  netRow.innerHTML = `<td><span class="catname"><span class="arrow"><img src="icons/chevron-right.svg" alt=""></span><span class="cell-label">Net</span></span></td>` +
    `<td class="num">${fmt(netPlan)}</td>` +
    numDiffCell(netActual, netPlan, signCls(netActual)) +
    forecastCell(netForecast, netPlan, signCls(netForecast));
  tbody.appendChild(netRow);
  tbody.appendChild(groupGapRow(colCount));

  function groupHeaderRow(kind, label, group, totalColorClass){
    const isOpen = openGroups.has(kind);
    const tr = document.createElement('tr');
    tr.className = 'group-row' + (isOpen?' open':'');
    tr.innerHTML = `<td><span class="catname"><span class="arrow${isOpen?' open':''}"><img src="icons/chevron-right.svg" alt=""></span><span class="cell-label">${label}</span></span></td>` +
      `<td class="num">${fmt(group.totPlan)}</td>` +
      numDiffCell(group.totActual, group.totPlan, totalColorClass) +
      forecastCell(group.totForecast, group.totPlan);
    tr.addEventListener('click', ()=>{
      if (openGroups.has(kind)) openGroups.delete(kind); else openGroups.add(kind);
      renderMid();
    });
    return tr;
  }

  tbody.appendChild(groupHeaderRow('income', 'Income', incomeGroup, 'group-total-income'));
  if (openGroups.has('income')){
    if (incomeGroup.rows.length === 0){
      tbody.appendChild(emptyGroupRow('No income categories loaded yet.', colCount));
    } else {
      incomeGroup.rows.forEach(row=>tbody.appendChild(row));
    }
  }
  tbody.appendChild(groupGapRow(colCount));

  tbody.appendChild(groupHeaderRow('expenses', 'Spending', spendingGroup, 'group-total-spending'));
  if (openGroups.has('expenses')){
    if (spendingGroup.rows.length === 0){
      tbody.appendChild(emptyGroupRow('No expense categories loaded yet.', colCount));
    } else {
      spendingGroup.rows.forEach(row=>tbody.appendChild(row));
    }
  }

  return table;
}

/* ---- Search results (flat, all transactions) ---- */
// ---- Transactions page — a tab (not a search-triggered overlay): it
// defaults to showing every transaction, with the search field acting as
// a live filter on that list. The title bar (with the search input) is
// built once per visit to the tab; typing only rebuilds the results body
// below it via refresh(), so the input never gets torn down and re-focused
// mid-keystroke the way a full renderMid() would.
// Columns the Transactions tab's search box can match against — 'all'
// (the original concatenated-field behavior) or one specific transaction
// property, picked via the field-scope select inline in the results blurb
// (see renderTransactionsBody) once there's a search term to scope. Each
// value is also the transaction object's own property name (see
// filteredSearchTxns), so no separate getter map is needed.
const SEARCH_FIELDS = [
  ['all', 'any column'],
  ['description', 'description'],
  ['category', 'category'],
  ['subcategory', 'subcategory'],
  ['account', 'account'],
  ['type', 'type'],
];

// Rounds up to a "clean" axis ceiling (1/2/5 * 10^n) so gridline labels are
// nice round numbers rather than an arbitrary fraction of the data max.
function niceCeil(v){
  if (v <= 0) return 1;
  const exp = Math.floor(Math.log10(v));
  const base = Math.pow(10, exp);
  const norm = v / base;
  const niceNorm = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
  return niceNorm * base;
}
// A "nice" y-axis domain spanning every series' values, including negative
// ones — a search's results can net out to a loss in a given month (Spend
// outweighing Income among whatever matched), so Net can dip below zero
// even though Income/Spend individually can't. 4 even steps sized off the
// larger of the positive/negative extent, so 0 always lands exactly on a
// gridline rather than at an arbitrary fraction of it.
function niceAxis(values){
  const max = Math.max(0, ...values);
  const min = Math.min(0, ...values);
  const step = niceCeil(Math.max(max, -min, 1)) / 4;
  let yMin = min < 0 ? Math.floor(min/step)*step : 0;
  let yMax = max > 0 ? Math.ceil(max/step)*step : 0;
  if (yMax === yMin) yMax = step*4; // all-zero data still renders as a flat baseline
  return { yMin, yMax, step };
}
// shape mirrors the actual mark: 'bar' for Income/Spend (diverging bars),
// 'line' for Net (see dataviz skill — legends mirror the mark).
function txnChartLegendItem(label, cls, shape){
  const item = document.createElement('span');
  item.className = 'txn-chart-legend-item';
  const swatch = document.createElement('span');
  swatch.className = 'txn-chart-legend-swatch '+shape+' '+cls;
  item.appendChild(swatch);
  const text = document.createElement('span');
  text.textContent = label;
  item.appendChild(text);
  return item;
}
// Sums income/spend per month from a given transaction list (see
// aggregate()'s income/expenses arrays, which this mirrors) so the chart
// can be rebuilt against whatever's currently filtered rather than always
// the full dataset. Always plots every month the full (unfiltered) dataset
// spans — DATA.monthsPresent — rather than just the months the filtered
// rows happen to touch, so a search that empties out a month's data plots
// it as a 0 rather than skipping it and collapsing the timeline.
function monthlyTotalsFromRows(rows){
  const income = new Map(), spend = new Map();
  let hasIncome = false, hasSpend = false;
  rows.forEach(t=>{
    if (t.type === 'Income'){ hasIncome = true; income.set(t.month, (income.get(t.month)||0) + t.amount); }
    else if (t.type === 'Expenses'){ hasSpend = true; spend.set(t.month, (spend.get(t.month)||0) - t.amount); }
  });
  const months = DATA.monthsPresent;
  const incomeVals = months.map(mi => Math.round((income.get(mi)||0)*100)/100);
  const spendVals = months.map(mi => Math.round((spend.get(mi)||0)*100)/100);
  // Net — same income-minus-spend convention as DATA.net (see aggregate())
  // — rather than a raw sum of every matched row's amount, so it agrees
  // with the Income/Spend lines beside it even when a search also pulls in
  // rows of some other transaction type.
  const netVals = incomeVals.map((v,i)=>Math.round((v-spendVals[i])*100)/100);
  return { months, incomeVals, spendVals, netVals, hasIncome, hasSpend };
}
// Daily counterpart of monthlyTotalsFromRows, for the Transactions chart's
// Daily view. Unlike monthsPresent (only months that actually have a
// transaction), this fills every calendar day between the full (unfiltered)
// dataset's first and last transaction date — DATA.transactions is already
// sorted ascending (see aggregate()) — because a day with zero income/spend
// is a real, meaningful 0 at daily granularity (most days have no
// transaction at all), not a gap to skip the way a wholly-dataless month
// would be.
function dailyTotalsFromRows(rows){
  const income = new Map(), spend = new Map();
  let hasIncome = false, hasSpend = false;
  rows.forEach(t=>{
    if (t.type === 'Income'){ hasIncome = true; income.set(t.date, (income.get(t.date)||0) + t.amount); }
    else if (t.type === 'Expenses'){ hasSpend = true; spend.set(t.date, (spend.get(t.date)||0) - t.amount); }
  });
  const txns = DATA.transactions;
  const days = [];
  if (txns.length){
    const cursor = new Date(txns[0].date+'T00:00:00');
    const end = new Date(txns[txns.length-1].date+'T00:00:00');
    // Local getters, not toISOString() — cursor is local midnight (see
    // the 'T00:00:00' parse above), and toISOString() renders in UTC,
    // which would shift the date by a day in any timezone ahead of UTC.
    const pad = n => String(n).padStart(2,'0');
    while (cursor <= end){
      days.push(`${cursor.getFullYear()}-${pad(cursor.getMonth()+1)}-${pad(cursor.getDate())}`);
      cursor.setDate(cursor.getDate()+1);
    }
  }
  const incomeVals = days.map(d => Math.round((income.get(d)||0)*100)/100);
  const spendVals = days.map(d => Math.round((spend.get(d)||0)*100)/100);
  const netVals = incomeVals.map((v,i)=>Math.round((v-spendVals[i])*100)/100);
  return { days, incomeVals, spendVals, netVals, hasIncome, hasSpend };
}
// A single-series chart's flat "typical month" reference — excludes the
// most recent month from the average whenever that month's own data
// stops short of its last calendar day (see DATA.currentDay, set from
// the latest transaction actually seen in it), so a still-accumulating
// month's inherently smaller total doesn't pull a straight average down
// every time the chart redraws. Falls back to averaging every month,
// partial one included, if excluding it would leave nothing left to
// average (a one-month dataset).
function monthlyAverageExcludingPartialMonth(vals, months){
  if (!vals.length) return null;
  const lastMonth = months[months.length-1];
  const isPartialLastMonth = lastMonth === DATA.currentMonthIndex && DATA.currentDay != null
    && DATA.currentDay < daysInMonth(DATA.year, lastMonth);
  const sample = (isPartialLastMonth && vals.length > 1) ? vals.slice(0, -1) : vals;
  return sample.reduce((a,b)=>a+b, 0) / sample.length;
}
// Daily view's own flat reference — a plain mean, with no partial-period
// exclusion: unlike a month, "today" is never a partial day in this data
// (it's simply the latest day any transaction landed on), so there's
// nothing to carve back out the way there is at monthly granularity.
function dailyAverage(vals){
  return vals.length ? vals.reduce((a,b)=>a+b, 0) / vals.length : null;
}
// Monthly income vs. spend vs. net line chart, sitting above the
// Transactions table — rebuilt on every search/filter keystroke (see
// refresh() in renderTransactionsPage) against the same rows the table
// below shows, so the two always agree. Builds directly into `host`
// (clearing it first) rather than returning a detached node: the plot
// area's viewBox is sized off its own *measured* rendered width — see
// draw() below — which only has a real value once it's attached to the
// document, and it needs to redo that measurement on every resize (window
// resize, or the right panel expanding/collapsing, both of which change
// the mid panel's width without changing the SVG's own markup).
function renderTransactionsChart(host, rows, onMonthClick){
  // A fresh ResizeObserver gets attached below on every call (one per
  // search/filter keystroke — see refresh() in renderTransactionsPage);
  // without disconnecting the previous call's observer first, each one
  // would keep firing on its now-detached, orphaned <div> forever.
  if (host._chartResizeObserver){ host._chartResizeObserver.disconnect(); }
  host.innerHTML = '';
  const wrap = document.createElement('div');
  wrap.className = 'txn-chart';
  host.appendChild(wrap);

  // Monthly plots bars for Income/Spend (when both are present); Daily
  // always plots lines — at day granularity a bar per day would be too
  // thin to read, and the dataviz skill's own bar-vs-line call is about
  // magnitude-at-a-glance vs. trend, which daily is squarely the latter
  // of (see renderYearNetChart, the same continuous-day/tooltip approach
  // this mirrors). `xs` is the x-axis's own list of buckets — month
  // indices in Monthly, 'YYYY-MM-DD' strings in Daily.
  const isDaily = txnChartView === 'daily';
  const { months, days, incomeVals, spendVals, netVals, hasIncome, hasSpend } =
    isDaily ? dailyTotalsFromRows(rows) : monthlyTotalsFromRows(rows);
  const xs = isDaily ? days : months;
  if (!xs.length){
    wrap.classList.add('txn-chart-empty-state');
    wrap.textContent = 'No transaction data yet — import a CSV to see income and spending trends.';
    return;
  }

  // Diverging marks (Income up, Spend down from a shared zero baseline)
  // only make sense once there's something on both sides to diverge
  // between — a search that only turns up one transaction type (or
  // neither) instead gets a single plain line, with no separate Net
  // (which would just retrace that one line exactly).
  const bothTypes = hasIncome && hasSpend;
  // Computed once here (not per-resize inside draw()) since neither
  // depends on the plot's measured pixel width — draw() and the legend
  // below both just read these.
  const singleCls = bothTypes ? null : hasIncome ? 'pos' : hasSpend ? 'neg' : 'net';
  const singleVals = bothTypes ? null : hasIncome ? incomeVals : hasSpend ? spendVals : netVals;
  const singleAvg = bothTypes ? null
    : isDaily ? dailyAverage(singleVals) : monthlyAverageExcludingPartialMonth(singleVals, months);

  const head = document.createElement('div');
  head.className = 'txn-chart-head';
  const headLeft = document.createElement('div');
  headLeft.className = 'txn-chart-head-left';
  const title = document.createElement('div');
  title.className = 'txn-chart-title';
  title.textContent = bothTypes ? 'Transactions'
    : hasIncome ? 'Income'
    : hasSpend ? 'Spend'
    : (isDaily ? 'Daily net' : 'Monthly net');
  headLeft.appendChild(title);
  const viewPills = document.createElement('div');
  viewPills.className = 'pills';
  [['monthly','Monthly'],['daily','Daily']].forEach(([key,label])=>{
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pill pill-compact' + (txnChartView===key ? ' active' : '');
    b.textContent = label;
    b.addEventListener('click', ()=>{
      txnChartView = key;
      renderTransactionsChart(host, rows, onMonthClick);
    });
    viewPills.appendChild(b);
  });
  headLeft.appendChild(viewPills);
  head.appendChild(headLeft);
  wrap.appendChild(head);
  // A single series needs no legend entry for the line itself — its one
  // color is already named by the title above (see dataviz skill's
  // marks-and-anatomy.md) — but the average reference line drawn beside it
  // (see monthlyAverageExcludingPartialMonth/dailyAverage) is a second,
  // distinct mark, so it still gets a legend of its own rather than an
  // on-chart label.
  const legend = document.createElement('div');
  legend.className = 'txn-chart-legend';
  if (bothTypes){
    // Both views bar Income/Spend now (diverging in Daily, side-by-side
    // in Monthly — see the bothTypes branches in draw() below). Neither
    // gives Net a mark/legend entry of its own anymore — its value
    // already sits as a direct label (Monthly) or a tooltip row (Daily),
    // with nothing left to key a swatch to.
    legend.appendChild(txnChartLegendItem('Income', 'pos', 'bar'));
    legend.appendChild(txnChartLegendItem('Spend', 'neg', 'bar'));
  } else {
    // The value rides the line itself too (see draw()'s avg-line block
    // below) — this is a second, parenthetical mention naming the period
    // it's averaged over (a month in Monthly, a day in Daily — see
    // monthlyAverageExcludingPartialMonth/dailyAverage), not a
    // replacement for the on-chart figure.
    legend.appendChild(txnChartLegendItem(`Avg (${fmt(singleAvg)}/${isDaily ? 'day' : 'month'})`, 'net', 'line'));
  }
  head.appendChild(legend);

  const plotHost = document.createElement('div');
  plotHost.className = 'txn-chart-plot';
  wrap.appendChild(plotHost);

  // padT carries extra room (vs. a bare axis) for Monthly's direct value
  // labels sitting just above each bar/dot — see draw() below. padB stays
  // plain axis-label clearance everywhere except Monthly's bothTypes view,
  // which needs extra room below the 0 baseline for Net's own fixed
  // label — 16px under the baseline, then its own ~14.5px glyph height,
  // then a few px of breathing room before the x-axis month label (H-6,
  // itself ~10.5px tall above its own baseline) — measured empirically
  // against the real rendered glyphs rather than guessed, same as every
  // other gap on this chart.
  const H = 220, padL = 48, padR = 16, padT = 28, padB = (!isDaily && bothTypes) ? 52 : 28;
  // Neither view plots Net anymore (see the bothTypes branches in draw()
  // below — its value rides a label/tooltip instead, never a mark against
  // this scale), so the domain only has to fit Income/Spend themselves:
  // side-by-side, both positive, in Monthly; diverging (Spend negated) in
  // Daily. Single-series mode only has that one series' own values in
  // play either way.
  const domainVals = bothTypes
    ? (isDaily ? [...incomeVals, ...spendVals.map(v=>-v)] : [...incomeVals, ...spendVals])
    : hasIncome ? incomeVals : hasSpend ? spendVals : netVals;
  const { yMin, yMax, step } = niceAxis(domainVals);
  const svgNS = 'http://www.w3.org/2000/svg';
  // Daily's hover tooltip — plain HTML (not SVG), same reasoning/pattern
  // as renderYearNetChart's own .year-chart-tooltip: its text can reflow
  // and be repositioned without fighting the viewBox's coordinate system.
  // Created once here (not inside draw()) so it survives across redraws;
  // draw() re-appends it to the fresh plotHost each time, only when
  // isDaily — see below.
  const tooltip = document.createElement('div');
  tooltip.className = 'txn-chart-tooltip';

  // Redrawn on every resize with the plot's own current pixel width as the
  // viewBox width — a 1:1 CSS-px-to-viewBox-unit mapping in both axes, so
  // circles (dots, hover markers) stay circular instead of the ellipses a
  // fixed viewBox + preserveAspectRatio="none" would stretch them into
  // whenever the rendered width didn't happen to match that fixed width.
  function draw(){
    // renderMid() clears the whole mid panel (including this chart's own
    // wrap) on every navigation away from Transactions, without
    // disconnecting this ResizeObserver first — it can still fire once
    // more right after, reporting the now-detached wrap's collapsed
    // (0-width) layout. Bail out rather than measure that:
    // plotHost.getBoundingClientRect().width would read 0, clamp to 1, and
    // produce a negative innerW fed straight into an SVG <rect>'s width
    // attribute (see the matching fix/comment on renderYearNetChart).
    if (!plotHost.isConnected) return;
    plotHost.innerHTML = '';
    tooltip.style.opacity = 0;
    const svg = document.createElementNS(svgNS,'svg');
    svg.setAttribute('class','txn-chart-svg');
    plotHost.appendChild(svg);
    if (isDaily) plotHost.appendChild(tooltip);
    const W = Math.max(1, Math.round(svg.getBoundingClientRect().width));
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);

    const innerW = W - padL - padR, innerH = H - padT - padB;
    // A categorical band per day/month — both views are bars now, each
    // needing a slot to sit in rather than just a point — xFor is each
    // band's center.
    const bandW = innerW / xs.length;
    const xFor = i => padL + bandW*(i+0.5);
    const yFor = v => padT + innerH - innerH * (v-yMin)/(yMax-yMin);
    // fmt() prints "–" for a zero amount — fine in a table cell, but on
    // the chart a day/month with literally no income/spend/net still gets
    // a plain "0" (this always sees a real 0, never a true JS null —
    // monthlyTotalsFromRows/dailyTotalsFromRows already default a bucket
    // with no matching rows to 0 — but the null check stays as a
    // defensive fallback). Shared by Monthly's direct labels and Daily's
    // tooltip alike.
    function fmtChartValue(v){
      return (v == null || v === 0) ? '0' : fmt(v);
    }
    // The single-series flat reference (see monthlyAverageExcludingPartial-
    // Month/dailyAverage) — identical in both views, just fed a different
    // average, so it's drawn once here rather than duplicated per branch.
    function drawAvgLine(){
      const avgY = yFor(singleAvg);
      const avgLine = document.createElementNS(svgNS,'line');
      avgLine.setAttribute('x1', padL); avgLine.setAttribute('x2', W-padR);
      avgLine.setAttribute('y1', avgY); avgLine.setAttribute('y2', avgY);
      avgLine.setAttribute('class','txn-chart-avg-line');
      svg.appendChild(avgLine);
      const avgLabel = document.createElementNS(svgNS,'text');
      avgLabel.setAttribute('x', W-padR);
      // Flips below the line whenever it sits too close to the plot's top
      // edge for the label to fit above it without clipping.
      avgLabel.setAttribute('y', avgY - padT < 16 ? avgY + 14 : avgY - 6);
      avgLabel.setAttribute('text-anchor','end');
      avgLabel.setAttribute('class','txn-chart-avg-label num');
      avgLabel.textContent = fmt(singleAvg);
      svg.appendChild(avgLabel);
    }

    // Gridlines + y-axis labels, one per step from yMin to yMax (step
    // sized so 0 always lands exactly on one — see niceAxis).
    const stepCount = Math.round((yMax-yMin)/step);
    for (let s=0; s<=stepCount; s++){
      const v = yMin + step*s;
      const y = yFor(v);
      // The zero gridline reads as the chart's baseline (bars grow from
      // it, Net crosses it) — a hair brighter than the rest so it visually
      // anchors the chart, with its label spelled out as "0" rather than
      // fmt()'s usual "–" for a zero amount (which reads fine in a table
      // cell but looks like a missing/placeholder axis label here).
      const isBaseline = Math.abs(v) < step*1e-6;
      const line = document.createElementNS(svgNS,'line');
      line.setAttribute('x1',padL); line.setAttribute('x2',W-padR);
      line.setAttribute('y1',y); line.setAttribute('y2',y);
      line.setAttribute('class','txn-chart-grid'+(isBaseline?' baseline':''));
      svg.appendChild(line);
      const label = document.createElementNS(svgNS,'text');
      label.setAttribute('x', padL-8);
      label.setAttribute('y', y+4);
      label.setAttribute('text-anchor','end');
      // 'num' (the same class the tables' own amount cells use) gives this
      // the app-wide tabular-numeral font, rather than the axis label's
      // own default — reserved for actual numbers, so the month names
      // below don't get it too.
      label.setAttribute('class','txn-chart-axis-label num');
      label.textContent = isBaseline ? '0' : fmtAxis(v);
      svg.appendChild(label);
    }

    if (isDaily){
      // X-axis: a label at each month's own midpoint span within `xs`
      // (never one per day — could be hundreds) — the same idea as
      // renderYearNetChart's month-spanning labels on its full-year view.
      const monthSpans = [];
      xs.forEach((d,i)=>{
        const mi = parseInt(d.slice(5,7),10)-1;
        const lastSpan = monthSpans[monthSpans.length-1];
        if (lastSpan && lastSpan.mi === mi) lastSpan.end = i;
        else monthSpans.push({ mi, start: i, end: i });
      });
      monthSpans.forEach(({mi,start,end})=>{
        const t = document.createElementNS(svgNS,'text');
        t.setAttribute('x', xFor((start+end)/2));
        t.setAttribute('y', H-6);
        t.setAttribute('text-anchor','middle');
        t.setAttribute('class','txn-chart-axis-label');
        t.textContent = MONTHS[mi];
        svg.appendChild(t);
      });

      // One thin bar per day — diverging (Income up, Spend down from
      // zero) when both types are present, the same mark language
      // Monthly used before it switched to side-by-side bars (see
      // barPath in the Monthly branch below): daily density reads better
      // with the two sharing one slot than each getting its own sliver
      // of an already-thin band. Net never gets a mark of its own here —
      // its value still shows in the hover tooltip below, just nothing
      // plotted against the axis for it (see domainVals above).
      const barW = Math.min(8, Math.max(1, bandW*0.6));
      function barPath(v, cx, w){
        const y0 = yFor(0), y1 = yFor(v);
        const y = Math.min(y0,y1), h = Math.abs(y1-y0);
        if (h < 0.5) return null; // nothing to show for a ~0 day
        const r = Math.min(2, w/2, h);
        const x = cx - w/2;
        return v >= 0
          ? `M${x},${y+h} L${x},${y+r} Q${x},${y} ${x+r},${y} L${x+w-r},${y} Q${x+w},${y} ${x+w},${y+r} L${x+w},${y+h} Z`
          : `M${x},${y} L${x+w},${y} L${x+w},${y+h-r} Q${x+w},${y+h} ${x+w-r},${y+h} L${x+r},${y+h} Q${x},${y+h} ${x},${y+h-r} Z`;
      }
      function drawBars(vals, cls){
        return vals.map((v,i)=>{
          const d = barPath(v, xFor(i), barW);
          if (!d) return null;
          const path = document.createElementNS(svgNS,'path');
          path.setAttribute('d', d);
          path.setAttribute('class','txn-chart-bar '+cls);
          svg.appendChild(path);
          return path;
        });
      }

      let incomeBars = null, spendBars = null, singleBars = null;
      if (bothTypes){
        incomeBars = drawBars(incomeVals, 'pos');
        spendBars = drawBars(spendVals.map(v=>-v), 'neg');
      } else {
        // The rare net-only fallback (no Income or Spend rows at all —
        // see singleCls) has no fixed color of its own, so each bar
        // recolors by its own day's sign, same as every other net-by-
        // sign mark on this chart.
        singleBars = singleCls === 'net'
          ? singleVals.map((v,i)=>{
              const d = barPath(v, xFor(i), barW);
              if (!d) return null;
              const path = document.createElementNS(svgNS,'path');
              path.setAttribute('d', d);
              path.setAttribute('class','txn-chart-bar '+(v>=0?'pos':'neg'));
              svg.appendChild(path);
              return path;
            })
          : drawBars(singleVals, singleCls);
        // A lone series has nothing beside it to compare against, so give
        // it a flat average reference, same role as Monthly's own Avg
        // line — just fed dailyAverage instead.
        drawAvgLine();
      }

      // Hover: the day's band washes + its bar(s) brighten (same pair as
      // Monthly's own hover — see markAt there), plus a crosshair guide
      // and a tooltip naming the date and every series' value, including
      // Net — this is the swap for Monthly's direct per-point labels,
      // which would be unreadable at this many points (see padB above).
      const overlay = document.createElementNS(svgNS,'rect');
      overlay.setAttribute('x',padL); overlay.setAttribute('y',0);
      overlay.setAttribute('width', innerW); overlay.setAttribute('height', H);
      overlay.setAttribute('class','txn-chart-overlay daily');
      svg.appendChild(overlay);

      const hoverLine = document.createElementNS(svgNS,'line');
      hoverLine.setAttribute('y1', padT); hoverLine.setAttribute('y2', padT+innerH);
      hoverLine.setAttribute('class','txn-chart-hover-line');
      svg.appendChild(hoverLine);

      // The clicked/selected day's own guide (see txnDayFilter) — stays
      // put in the chart's accent color rather than fading on
      // pointerleave like the hover line above, so the current filter
      // reads at a glance even after the pointer moves away.
      const selectedLine = document.createElementNS(svgNS,'line');
      selectedLine.setAttribute('y1', padT); selectedLine.setAttribute('y2', padT+innerH);
      selectedLine.setAttribute('class','txn-chart-selected-line');
      svg.appendChild(selectedLine);
      const selectedIdx = txnDayFilter === null ? -1 : xs.indexOf(txnDayFilter);
      if (selectedIdx >= 0){
        const x = xFor(selectedIdx);
        selectedLine.setAttribute('x1', x); selectedLine.setAttribute('x2', x);
        selectedLine.style.opacity = 1;
      }

      function dayIndexAt(e){
        const pt = svg.createSVGPoint();
        pt.x = e.clientX; pt.y = e.clientY;
        const loc = pt.matrixTransform(svg.getScreenCTM().inverse());
        return Math.max(0, Math.min(xs.length-1, Math.floor((loc.x - padL)/bandW)));
      }
      function dateLabel(d){
        return `${MONTHS[parseInt(d.slice(5,7),10)-1]} ${parseInt(d.slice(8,10),10)}`;
      }
      let hoveredBars = [];
      function showAt(i){
        const x = xFor(i);
        hoverLine.setAttribute('x1',x); hoverLine.setAttribute('x2',x);
        hoverLine.style.opacity = 1;

        hoveredBars.forEach(b=>b.classList.remove('hover'));
        hoveredBars = (bothTypes ? [incomeBars[i], spendBars[i]] : [singleBars[i]]).filter(Boolean);
        hoveredBars.forEach(b=>b.classList.add('hover'));

        let rows;
        if (bothTypes){
          const netCls = netVals[i] >= 0 ? 'pos' : 'neg';
          rows = [['Income', incomeVals[i], 'pos'], ['Spend', spendVals[i], 'neg'], ['Net', netVals[i], netCls]];
        } else {
          const dotCls = singleCls === 'net' ? (singleVals[i]>=0?'pos':'neg') : singleCls;
          const label = hasIncome ? 'Income' : hasSpend ? 'Spend' : 'Net';
          rows = [[label, singleVals[i], dotCls]];
        }
        tooltip.innerHTML = `<div class="txn-chart-tooltip-date">${dateLabel(xs[i])}</div>` +
          rows.map(([label,v,cls])=>
            // Net is a derived figure (Income minus Spend), not a third
            // measured value alongside them — the divider sets it apart as
            // a total, the way a receipt rules off its sum.
            (bothTypes && label==='Net' ? `<div class="txn-chart-tooltip-divider"></div>` : '') +
            `<div class="txn-chart-tooltip-row"><span class="txn-chart-tooltip-label">${label}</span><span class="num ${cls}">${fmtChartValue(v)}</span></div>`
          ).join('');
        tooltip.style.opacity = 1;
        // Flips to the guide's left whenever it'd otherwise overflow the
        // card's right edge — tooltip.offsetWidth only has a real value
        // once it's in the document with real content, both true here.
        const tipW = tooltip.offsetWidth;
        tooltip.style.left = (x + tipW + 16 > W ? x - tipW - 12 : x + 12) + 'px';
        tooltip.style.top = padT + 'px';
      }
      function hide(){
        hoverLine.style.opacity = 0;
        hoveredBars.forEach(b=>b.classList.remove('hover'));
        hoveredBars = [];
        tooltip.style.opacity = 0;
      }
      overlay.addEventListener('pointermove', (e)=> showAt(dayIndexAt(e)));
      overlay.addEventListener('pointerleave', hide);
      // Clicking toggles that day as a filter on the table below (see
      // txnDayFilter/renderTransactionsBody) — clears any month filter left
      // over from Monthly, since the two are mutually exclusive.
      overlay.addEventListener('click', (e)=>{
        const day = xs[dayIndexAt(e)];
        txnDayFilter = (txnDayFilter === day) ? null : day;
        txnMonthFilter = null;
        if (onMonthClick) onMonthClick();
      });
    } else {
      // Hover column highlight — sits behind everything (drawn first),
      // toggled visible for whichever month's band the pointer is over
      // (see showAt/hide below), a backdrop for the bars' own hover lift.
      // Spans the full height (not just the plot's inner area) since it's
      // also the visual for a *clicked* month (see the overlay's click
      // handler below), which needs to read clearly against the value
      // labels and month name living in the top/bottom padding too.
      const hoverBand = document.createElementNS(svgNS,'rect');
      hoverBand.setAttribute('y', 0);
      hoverBand.setAttribute('height', H);
      hoverBand.setAttribute('class','txn-chart-hover-band');
      svg.appendChild(hoverBand);

      // The clicked/selected month's own persistent backdrop — separate
      // from hoverBand so the two can show at once (hovering a different
      // month while one stays selected), each in its own styling — see
      // the "persistent selected state" block near the bottom of draw().
      const selectedBand = document.createElementNS(svgNS,'rect');
      selectedBand.setAttribute('y', 0);
      selectedBand.setAttribute('height', H);
      selectedBand.setAttribute('class','txn-chart-selected-band');
      svg.appendChild(selectedBand);

      // X-axis month labels.
      months.forEach((mi,i)=>{
        const t = document.createElementNS(svgNS,'text');
        t.setAttribute('x', xFor(i));
        t.setAttribute('y', H-6);
        t.setAttribute('text-anchor','middle');
        t.setAttribute('class','txn-chart-axis-label');
        t.textContent = MONTHS[mi];
        svg.appendChild(t);
      });

      // Income/Spend: two side-by-side bars per month when both types are
      // present, both growing up from the shared zero baseline (see mark
      // specs: capped rather than filling the band; 4px rounded data-end,
      // square at the baseline; 2px gap between adjacent fills) — with Net
      // as a line on top, still centered on the band. A search that only
      // turns up one transaction type has nothing to show side-by-side, so
      // it's drawn as a single plain line instead, with no bars and no
      // separate Net (which would just retrace it).
      const barGap = 2;
      const barW = Math.min(20, Math.max(2, bandW*0.22));
      const incomeCx = i => xFor(i) - barW/2 - barGap/2;
      const spendCx = i => xFor(i) + barW/2 + barGap/2;
      function barPath(v, cx, w){
        const y0 = yFor(0), y1 = yFor(v);
        const h = y0 - y1;
        if (h < 0.5) return null; // nothing to show for a ~0 month
        const r = Math.min(4, w/2, h);
        const x = cx - w/2;
        return `M${x},${y0} L${x},${y1+r} Q${x},${y1} ${x+r},${y1} L${x+w-r},${y1} Q${x+w},${y1} ${x+w},${y1+r} L${x+w},${y0} Z`;
      }
      function drawBars(vals, cls, cxFor){
        return vals.map((v,i)=>{
          const d = barPath(v, cxFor(i), barW);
          if (!d) return null;
          const path = document.createElementNS(svgNS,'path');
          path.setAttribute('d', d);
          path.setAttribute('class','txn-chart-bar '+cls);
          svg.appendChild(path);
          return path;
        });
      }
      function drawLine(vals, cls){
        const points = vals.map((v,i)=>[xFor(i), yFor(v)]);
        const poly = document.createElementNS(svgNS,'polyline');
        poly.setAttribute('points', points.map(p=>p.join(',')).join(' '));
        poly.setAttribute('class','txn-chart-line '+cls);
        svg.appendChild(poly);
        points.forEach(([x,y],i)=>{
          const c = document.createElementNS(svgNS,'circle');
          c.setAttribute('cx',x); c.setAttribute('cy',y); c.setAttribute('r',4);
          // The Net line's own stroke stays a neutral dashed white (its
          // series identity — see the legend), but each dot on it recolors
          // by that month's sign, since "up" and "down" mean something
          // different for a derived income-minus-spend line than they do
          // for Income/Spend's own fixed-color marks.
          const dotCls = cls === 'net' ? (vals[i] >= 0 ? 'pos' : 'neg') : cls;
          c.setAttribute('class','txn-chart-dot '+dotCls);
          svg.appendChild(c);
        });
        return points;
      }

      let incomeBars = null, spendBars = null, singlePoints = null;
      if (bothTypes){
        incomeBars = drawBars(incomeVals, 'pos', incomeCx);
        spendBars = drawBars(spendVals, 'neg', spendCx);
        // No Net line here (see the legend comment above) — its value
        // already rides a direct label fixed under the month name (see
        // netLabels below), so a second, redundant mark would just repeat
        // it without adding anything a reader can't already see.
      } else {
        singlePoints = drawLine(singleVals, singleCls);
        // A lone line has nothing beside it to compare against (no
        // Income/Spend split to read it off of), so give it a flat average
        // reference — see monthlyAverageExcludingPartialMonth for why the
        // most recent month sometimes doesn't count toward it. The legend
        // (see head above) names it "Avg"; the actual number rides the line
        // itself, same as every other direct label on this chart.
        drawAvgLine();
      }

      // Direct value labels, one per mark, drawn last (on top of
      // everything) — muted by default, brought to full contrast for
      // whichever month is hovered (see showAt/hide below) instead of a
      // hover-only tooltip bubble.
      // cls tags the label with the same pos/neg identity its own mark
      // uses (fixed for Income/Spend, sign-dependent for Net — see
      // drawLine's dotCls) — invisible normally, but it's what lets a
      // *selected* month's labels turn green/red by sign instead of a flat
      // color (see .txn-chart-value-label.selected in styles.css).
      function valueLabel(text, x, y, above, gap, cls){
        if (gap == null) gap = 8;
        const t = document.createElementNS(svgNS,'text');
        t.setAttribute('x', x);
        t.setAttribute('y', y);
        // 'num' — see the y-axis gridline labels above — matches this to
        // the same tabular-numeral font the tables' amount cells use.
        t.setAttribute('class','txn-chart-value-label num '+cls);
        t.textContent = text;
        svg.appendChild(t);
        // A baseline offset of `gap` isn't a `gap`px whitespace — most of it
        // gets eaten by the font's own ascent/descent above or below the
        // glyphs. Measure the rendered box and nudge the baseline so its
        // actual edge (not just its baseline) sits `gap` away from the mark.
        if (gap){
          const box = t.getBBox();
          const edge = above ? box.y + box.height : box.y;
          const wantEdge = above ? y - gap : y + gap;
          t.setAttribute('y', y + (wantEdge - edge));
        }
        return t;
      }
      let incomeLabels = null, spendLabels = null, netLabels = null, singleLabels = null;
      if (bothTypes){
        // Both bars only ever grow up now, so both label above their own
        // bar, each at its own cx (see incomeCx/spendCx above) — even a
        // ~0 month (barPath returned null, no bar drawn) still gets its
        // "0" label sitting right on the baseline.
        incomeLabels = incomeVals.map((v,i)=> valueLabel(fmtChartValue(v), incomeCx(i), yFor(v), true, undefined, 'pos'));
        spendLabels = spendVals.map((v,i)=> valueLabel(fmtChartValue(v), spendCx(i), yFor(v), true, undefined, 'neg'));
        // Net sits at a fixed spot just below the 0 gridline (16px, like
        // every other mark-to-label gap on this chart) instead of tracking
        // its own dot — that dot wanders all over the chart (it's wherever
        // Income minus Spend lands) and would otherwise need to dodge
        // whichever bar label it ends up next to; anchoring it to the
        // baseline instead reads as "the month's net result" and never
        // collides with anything. yFor(0) is the same y for every month
        // (the axis no longer dips below zero here — see domainVals
        // above), so this stays a fixed row same as before.
        netLabels = netVals.map((v,i)=> valueLabel(fmtChartValue(v), xFor(i), yFor(0), false, 16, v>=0?'pos':'neg'));
      } else {
        singleLabels = singleVals.map((v,i)=>{
          const cls = singleCls === 'net' ? (v>=0?'pos':'neg') : singleCls;
          // The dot itself has a 4px radius (see drawLine) — labeling from
          // its rim, not its center, so the measured gap below is real space
          // from the visible mark, not from a point 4px inside it.
          return singleCls === 'net'
            ? valueLabel(fmtChartValue(v), xFor(i), H-20, true, 0, cls)
            : valueLabel(fmtChartValue(v), xFor(i), singlePoints[i][1] + (v>=0 ? -4 : 4), v>=0, undefined, cls);
        });
      }

      // Per-month hover: snaps to the nearest month's band under the
      // pointer. Bars get their own lift and the direct labels above go
      // full-contrast (see showAt below); the hover band built earlier is
      // their shared backdrop; the line (Net, or the single series) keeps a
      // hover dot on its own point.
      // The base class carries the CSS opacity:0 (see styles.css) — set it
      // up front, not just inside markAt/showAt, so an untouched dot doesn't
      // sit at its default cx/cy of 0,0 rendering as a stray black circle at
      // the SVG's origin before anything is ever hovered or selected.
      const hoverDot = document.createElementNS(svgNS,'circle');
      hoverDot.setAttribute('r',5);
      hoverDot.setAttribute('class','txn-chart-hover-dot');
      svg.appendChild(hoverDot);
      // The selected month's own persistent dot — see the "persistent
      // selected state" block below; a bigger, teal-ringed sibling of
      // hoverDot so it reads as pinned rather than transient.
      const selectedDot = document.createElementNS(svgNS,'circle');
      selectedDot.setAttribute('r',6);
      selectedDot.setAttribute('class','txn-chart-selected-dot');
      svg.appendChild(selectedDot);

      // Spans the full height (see hoverBand above) so a click/hover
      // anywhere in a month's column — bars, dots, value labels, the month
      // name itself — all hit the same target.
      const overlay = document.createElementNS(svgNS,'rect');
      overlay.setAttribute('x',padL); overlay.setAttribute('y',0);
      overlay.setAttribute('width', innerW); overlay.setAttribute('height', H);
      overlay.setAttribute('class','txn-chart-overlay');
      svg.appendChild(overlay);

      function markAt(i, cls, band, dot){
        const x = xFor(i);
        band.setAttribute('x', x - bandW/2);
        band.setAttribute('width', bandW);
        band.style.opacity = 1;
        let bars = [], labels = [];
        if (bothTypes){
          bars = [incomeBars[i], spendBars[i]].filter(Boolean);
          labels = [incomeLabels[i], spendLabels[i], netLabels[i]].filter(Boolean);
          // No dot here — there's no Net line to track anymore (see the
          // legend/draw() comments above); the band wash plus the bars/
          // labels going full-contrast below are enough on their own.
        } else {
          labels = [singleLabels[i]].filter(Boolean);
          const y = singlePoints[i][1];
          const dotCls = singleCls === 'net' ? (singleVals[i]>=0?'pos':'neg') : singleCls;
          dot.setAttribute('cx',x); dot.setAttribute('cy', y);
          dot.setAttribute('class','txn-chart-'+cls+'-dot '+dotCls);
          dot.style.opacity = 1;
        }
        bars.forEach(b=>b.classList.add(cls));
        labels.forEach(l=>l.classList.add(cls));
        return { bars, labels };
      }

      // Persistent selected-month state (see txnMonthFilter/the overlay's
      // click handler below) — teal, matching the app's existing
      // selected-state convention (active pills/tabs), and independent of
      // hover: it stays marked even while hovering a *different* month, and
      // hovering the selected month itself just layers hover's white lift
      // on top, rather than the two states fighting over the same classes.
      const selectedIdx = txnMonthFilter === null ? -1 : months.indexOf(txnMonthFilter);
      if (selectedIdx >= 0) markAt(selectedIdx, 'selected', selectedBand, selectedDot);

      let hoveredBars = [], hoveredLabels = [];
      function showAt(i){
        hoveredBars.forEach(b=>b.classList.remove('hover'));
        hoveredLabels.forEach(l=>l.classList.remove('hover'));
        ({ bars: hoveredBars, labels: hoveredLabels } = markAt(i, 'hover', hoverBand, hoverDot));
      }
      function hide(){
        hoverBand.style.opacity = 0;
        hoveredBars.forEach(b=>b.classList.remove('hover'));
        hoveredBars = [];
        hoveredLabels.forEach(l=>l.classList.remove('hover'));
        hoveredLabels = [];
        hoverDot.style.opacity = 0;
      }
      function bandIndexAt(e){
        const pt = svg.createSVGPoint();
        pt.x = e.clientX; pt.y = e.clientY;
        const loc = pt.matrixTransform(svg.getScreenCTM().inverse());
        return Math.max(0, Math.min(months.length-1, Math.floor((loc.x - padL)/bandW)));
      }
      overlay.addEventListener('pointermove', (e)=> showAt(bandIndexAt(e)));
      overlay.addEventListener('pointerleave', hide);
      // Clicking a month toggles it as a filter on the table below (see
      // txnMonthFilter/renderTransactionsBody) — the chart itself is
      // unaffected, always showing every month's trend regardless. Clears
      // any day filter left over from Daily, since the two are mutually
      // exclusive.
      overlay.addEventListener('click', (e)=>{
        const mi = months[bandIndexAt(e)];
        txnMonthFilter = (txnMonthFilter === mi) ? null : mi;
        txnDayFilter = null;
        if (onMonthClick) onMonthClick();
      });
    }
  }
  draw();

  // ResizeObserver rather than a window 'resize' listener: the mid panel's
  // width also changes when the right panel expands/collapses, which
  // doesn't fire a window resize event.
  host._chartResizeObserver = new ResizeObserver(draw);
  host._chartResizeObserver.observe(wrap);
}
function renderTransactionsPage(mid){
  const titleBar = document.createElement('div');
  titleBar.className = 'mid-title transactions-toolbar';

  // Title + search share a 3-column row (title | search | spacer) so the
  // search bar sits dead-center in the bar regardless of the title's own
  // width, rather than just centered in the leftover space beside it (see
  // .transactions-toolbar-row below) — the spacer is title's mirror,
  // nothing else.
  const topRow = document.createElement('div');
  topRow.className = 'transactions-toolbar-row';
  const titleSpan = document.createElement('span');
  titleSpan.textContent = 'Transactions';
  topRow.appendChild(titleSpan);

  const searchWrap = document.createElement('div');
  searchWrap.className = 'search-wrap';
  searchWrap.innerHTML = `<img class="search-icon" src="icons/search.svg" alt="">`;
  const input = document.createElement('input');
  input.type = 'search';
  input.className = 'search-input';
  input.placeholder = 'Search transactions…';
  input.value = searchQuery;
  searchWrap.appendChild(input);

  // A custom clear button in place of the browser's own native
  // type="search" cancel icon (hidden via ::-webkit-search-cancel-button —
  // see styles.css) so it can use this app's own icon set.
  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'search-clear-btn';
  clearBtn.setAttribute('aria-label', 'Clear search');
  clearBtn.innerHTML = `<img src="icons/close.svg" alt="">`;
  clearBtn.hidden = !searchQuery;
  searchWrap.appendChild(clearBtn);
  topRow.appendChild(searchWrap);
  topRow.appendChild(document.createElement('span')); // spacer, mirrors titleSpan's column
  titleBar.appendChild(topRow);

  // The results blurb now lives directly under the search bar, in the
  // sticky header itself (see renderTransactionsHeading) rather than
  // scrolling away with the table below.
  const headingHost = document.createElement('div');
  titleBar.appendChild(headingHost);
  mid.appendChild(titleBar);

  const chartHost = document.createElement('div');
  mid.appendChild(chartHost);

  const body = document.createElement('div');
  body.className = 'mid-body';
  mid.appendChild(body);

  function refresh(){
    renderTransactionsChart(chartHost, filteredSearchTxns(), refresh);
    // txnMonthFilter/txnDayFilter (set by clicking a month/day in the chart
    // above) only ever narrow the table and heading, never the chart itself
    // — computed once here and shared by both below rather than each
    // re-deriving the same filtered set.
    const rows = filteredSearchTxns().filter(t =>
      (txnMonthFilter === null || t.month === txnMonthFilter) &&
      (txnDayFilter === null || t.date === txnDayFilter)
    );
    headingHost.innerHTML = '';
    headingHost.appendChild(renderTransactionsHeading(rows, refresh));
    body.innerHTML = '';
    body.appendChild(renderTransactionsBody(rows, refresh));
  }
  input.addEventListener('input', (e)=>{
    searchQuery = e.target.value.trim();
    clearBtn.hidden = !searchQuery;
    refresh();
  });
  clearBtn.addEventListener('click', ()=>{
    searchQuery = '';
    input.value = '';
    clearBtn.hidden = true;
    refresh();
    input.focus();
  });
  refresh();
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}
// The results blurb doubles as the field-scope picker's home once there's
// a search term to scope: "N transactions matching '...' in [field
// select], totaling [amount]" — with no query, it's just "N transactions,
// totaling [amount]" (see refresh() above, which rebuilds this on every
// keystroke and field-select change alike, since both live in
// module-level searchQuery/searchField state).
function renderTransactionsHeading(rows, onSortChange){
  const heading = document.createElement('div');
  heading.className = 'search-heading';
  // Sum of whatever's currently visible — recalculates with every
  // search/filter keystroke and field-select change, since it's derived
  // from the same rows the table itself renders, not the full unfiltered
  // transaction list.
  const total = rows.reduce((a,t)=>a+t.amount,0);

  const countEl = document.createElement('b');
  countEl.textContent = rows.length;
  heading.appendChild(countEl);
  heading.appendChild(document.createTextNode(` transaction${rows.length===1?'':'s'}`));

  if (txnMonthFilter !== null){
    heading.appendChild(document.createTextNode(' in '));
    const monthChip = document.createElement('button');
    monthChip.type = 'button';
    monthChip.className = 'search-heading-month-chip';
    monthChip.textContent = monthFullName(txnMonthFilter);
    monthChip.setAttribute('aria-label', `Clear ${monthFullName(txnMonthFilter)} filter`);
    monthChip.addEventListener('click', ()=>{
      txnMonthFilter = null;
      onSortChange();
    });
    heading.appendChild(monthChip);
  }

  if (txnDayFilter !== null){
    heading.appendChild(document.createTextNode(' on '));
    const dayChip = document.createElement('button');
    dayChip.type = 'button';
    dayChip.className = 'search-heading-month-chip';
    dayChip.textContent = txnTableDateLabel(txnDayFilter);
    dayChip.setAttribute('aria-label', `Clear ${txnTableDateLabel(txnDayFilter)} filter`);
    dayChip.addEventListener('click', ()=>{
      txnDayFilter = null;
      onSortChange();
    });
    heading.appendChild(dayChip);
  }

  if (searchQuery){
    heading.appendChild(document.createTextNode(' matching "'));
    const queryEl = document.createElement('b');
    queryEl.textContent = searchQuery;
    heading.appendChild(queryEl);
    heading.appendChild(document.createTextNode('" in '));

    // A plain <select> here sizes its own closed-state box to its widest
    // OPTION, not its current selection (a native, CSS-unfixable quirk),
    // so a short pick like "account" would sit in a box wide enough for
    // "subcategory" — visible empty space no matter which side the text
    // aligns to. Instead: a visible text span, sized to hug only its own
    // current label the normal inline-block way, with the actual <select>
    // stretched via position:absolute to exactly match that span's box
    // (see .search-heading-field/-select) rather than sizing itself —
    // invisible, but still the thing that's actually clicked/focused/
    // opened, with the native picker and full keyboard support intact.
    const fieldWrap = document.createElement('span');
    fieldWrap.className = 'search-heading-field';
    const fieldLabel = document.createElement('span');
    fieldLabel.className = 'search-heading-field-label';
    fieldLabel.textContent = SEARCH_FIELDS.find(([v])=>v===searchField)[1];
    fieldWrap.appendChild(fieldLabel);

    const fieldSelect = document.createElement('select');
    fieldSelect.className = 'search-heading-field-select';
    SEARCH_FIELDS.forEach(([val,label])=>{
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = label;
      if (val === searchField) opt.selected = true;
      fieldSelect.appendChild(opt);
    });
    fieldSelect.addEventListener('change', ()=>{
      searchField = fieldSelect.value;
      onSortChange();
    });
    fieldWrap.appendChild(fieldSelect);
    heading.appendChild(fieldWrap);
  }

  heading.appendChild(document.createTextNode(', totaling '));
  const totalEl = document.createElement('b');
  totalEl.className = 'amt ' + signCls(total);
  totalEl.textContent = fmtSigned(total);
  heading.appendChild(totalEl);
  return heading;
}
function renderTransactionsBody(rows, onSortChange){
  const table = document.createElement('table');
  table.className = 'ledger txn-flat';
  const cols = [['date','Date'],['description','Description'],['amount','Amount'],['category','Category'],['subcategory','Subcategory'],['account','Account'],['type','Type']];
  const thead = document.createElement('thead');
  thead.innerHTML = `<tr>${cols.map(([k,l])=>`<th data-key="${k}">${l}${txnSort.key===k?`<img class="txn-sort-icon" src="icons/chevron-${txnSort.dir===1?'up':'down'}.svg" alt="">`:''}</th>`).join('')}</tr>`;
  thead.querySelectorAll('th').forEach(th=>{
    th.addEventListener('click', ()=>{
      const key = th.dataset.key;
      if (txnSort.key===key) txnSort.dir*=-1; else txnSort = { key, dir:1 };
      onSortChange();
    });
  });
  table.appendChild(thead);
  const tbody = document.createElement('tbody');
  if (rows.length===0){
    tbody.innerHTML = `<tr><td colspan="7" class="empty-table">No transactions match.</td></tr>`;
  } else {
    rows.forEach(t=>{
      const tr = document.createElement('tr');
      tr.innerHTML = `<td class="num">${txnTableDateLabel(t.date)}</td><td>${escapeHTML(t.description)}</td>` +
        `<td class="num" style="color:${t.amount<0?'var(--negative)':'var(--positive)'}">${fmt(t.amount)}</td>` +
        `<td>${escapeHTML(t.category)}</td><td>${escapeHTML(t.subcategory)}</td><td>${escapeHTML(t.account)}</td><td>${escapeHTML(t.type)}</td>`;
      tbody.appendChild(tr);
    });
  }
  table.appendChild(tbody);
  return wrapScroll(table);
}
function filteredSearchTxns(){
  const q = searchQuery.toLowerCase();
  // searchField (see SEARCH_FIELDS) is either 'all' — the original
  // concatenated-field match — or one specific column, whose name doubles
  // as the transaction object's own property name.
  let rows = DATA.transactions.filter(t => searchField === 'all'
    ? (t.description+' '+t.category+' '+t.subcategory+' '+t.account+' '+t.type).toLowerCase().includes(q)
    : String(t[searchField]||'').toLowerCase().includes(q)
  );
  const { key, dir } = txnSort;
  rows = rows.slice().sort((a,b)=>{
    let av=a[key], bv=b[key];
    if (typeof av === 'string'){ av=av.toLowerCase(); bv=bv.toLowerCase(); }
    if (av<bv) return -1*dir;
    if (av>bv) return 1*dir;
    return 0;
  });
  return rows;
}
function escapeHTML(s){
  return String(s==null?'':s).replace(/[&<>"']/g, c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

/* ============================================================
   CHARTS PAGE
   A year-long line chart plotting cumulative net (income minus
   spending) against time: Budgeted (the plan, independent of any
   actuals — one point per month boundary) against Actual (one
   point per day, Jan 1 through the latest day with transaction
   data) which then continues as a dotted Forecast — past months'
   actuals plus the current month's blended forecast plus future
   months' plan, the same figures the Year table's Forecast pill
   uses (see projectedMonthly) — through Dec 31.
   ============================================================ */
function yearChartLegendItem(label, cls){
  const item = document.createElement('span');
  item.className = 'year-chart-legend-item';
  const swatch = document.createElement('span');
  swatch.className = 'year-chart-legend-swatch '+cls;
  item.appendChild(swatch);
  const text = document.createElement('span');
  text.textContent = label;
  item.appendChild(text);
  return item;
}
function renderChartsPage(mid){
  const titleBar = document.createElement('div');
  titleBar.className = 'mid-title';
  titleBar.textContent = 'Charts';
  mid.appendChild(titleBar);

  const body = document.createElement('div');
  body.className = 'mid-body charts-mid-body';
  mid.appendChild(body);

  const chartHost = document.createElement('div');
  body.appendChild(chartHost);
  renderYearNetChart(chartHost);
}
// Cumulative day-of-year count through the END of the given calendar date
// (year's Jan 1 -> 1, Dec 31 -> 365 or 366) — the shared x-axis unit for
// both series below, including the Budgeted series' month-boundary points
// (see monthEndDayCounts).
function dayOfYearEnd(year, monthIndex, dayOfMonth){
  let days = dayOfMonth;
  for (let m=0; m<monthIndex; m++) days += daysInMonth(year, m);
  return days;
}
function monthEndDayCounts(year){
  const out = [];
  let acc = 0;
  for (let m=0; m<12; m++){ acc += daysInMonth(year, m); out.push(acc); }
  return out;
}
// Inverse of dayOfYearEnd/monthEndDayCounts — the calendar month/day a given
// day-of-year count falls on (dc=1 -> Jan 1).
function dateFromDayCount(monthEnds, dc){
  let m = 0;
  while (m < 11 && dc > monthEnds[m]) m++;
  const prevEnd = m === 0 ? 0 : monthEnds[m-1];
  return { month: m, day: Math.max(1, dc - prevEnd) };
}
// Reads a value off a sorted (dayCount, cumulative value) series at an
// arbitrary day, linearly interpolating between its two surrounding points.
// Works whether the series is sparse (today: Budgeted's 12 month-boundary
// points, Forecast's handful of month-boundary points) or dense (Actual's
// one point per real day) — a day that falls exactly on a point just
// interpolates to itself. This is also what lets Budgeted move to per-day
// granularity later (see the comment on renderYearNetChart) without this
// lookup — or the hover UI built on it — needing to change at all: a denser
// `points` array interpolates (in the limit, looks up) the same way a
// sparser one does.
function valueAtDay(points, dc){
  if (!points.length) return null;
  if (dc <= points[0][0]) return points[0][1];
  const last = points[points.length-1];
  if (dc >= last[0]) return last[1];
  for (let i=1; i<points.length; i++){
    const [x1,y1] = points[i];
    if (dc > x1) continue;
    const [x0,y0] = points[i-1];
    if (x1 === x0) return y1;
    return y0 + (y1-y0) * (dc-x0)/(x1-x0);
  }
  return last[1];
}
// Crops a sorted (dayCount, value) series to [viewStart, viewEnd], clipped
// first to the series' own natural domain (its first/last point) so a view
// window wider than, say, Forecast's own span doesn't flat-line it out to
// the window's edge — see the two callers in renderYearNetChart (Budgeted
// spans the whole year; Actual stops at today; Forecast picks up there).
// The crop boundaries themselves are interpolated (via valueAtDay) rather
// than snapped to the nearest real point, so a zoomed-in view's line still
// starts/ends exactly at the view's edge instead of just inside it.
function clipToWindow(points, viewStart, viewEnd){
  if (!points.length) return points;
  const lo = Math.max(viewStart, points[0][0]);
  const hi = Math.min(viewEnd, points[points.length-1][0]);
  if (lo > hi) return [];
  const within = points.filter(([dc])=> dc > lo && dc < hi);
  return [[lo, valueAtDay(points, lo)], ...within, [hi, valueAtDay(points, hi)]];
}
function renderYearNetChart(host){
  if (host._chartResizeObserver){ host._chartResizeObserver.disconnect(); }
  host.innerHTML = '';
  const wrap = document.createElement('div');
  wrap.className = 'year-chart';
  host.appendChild(wrap);

  const year = DATA.year;
  const monthEnds = monthEndDayCounts(year);
  const totalDays = monthEnds[11];
  const cmi = DATA.currentMonthIndex;
  // The 4-Week toggle needs "today" to center its window on — fall back to
  // the full year whenever there's no transaction data to anchor it,
  // regardless of whatever chartRange a previous session left behind.
  const range = cmi != null ? chartRange : 'year';

  const head = document.createElement('div');
  head.className = 'year-chart-head';
  const headLeft = document.createElement('div');
  headLeft.className = 'year-chart-head-left';
  const title = document.createElement('div');
  title.className = 'year-chart-title';
  title.textContent = cashBalance && cashBalanceEnabled
    ? (range === '4w' ? '4-Week Cash Balance' : `${year} Cash Balance`)
    : (range === '4w' ? '4-Week Net Cash Flow' : `${year} Net Cash Flow`);
  headLeft.appendChild(title);
  if (cmi != null){
    const pills = document.createElement('div');
    pills.className = 'pills';
    [['year','Full Year'],['4w','4-Week']].forEach(([key,label])=>{
      const b = document.createElement('button');
      b.className = 'pill pill-compact' + (range===key ? ' active' : '');
      b.textContent = label;
      b.addEventListener('click', ()=>{ chartRange = key; renderYearNetChart(host); });
      pills.appendChild(b);
    });
    headLeft.appendChild(pills);
  }
  head.appendChild(headLeft);
  const legend = document.createElement('div');
  legend.className = 'year-chart-legend';
  legend.appendChild(yearChartLegendItem('Budgeted', 'budget'));
  legend.appendChild(yearChartLegendItem('Actual', 'actual'));
  if (cmi != null) legend.appendChild(yearChartLegendItem('Forecast', 'forecast'));
  head.appendChild(legend);
  wrap.appendChild(head);

  // Budgeted — pure plan, independent of any actual spending, same as the
  // Year table's Budget pill. One point per calendar day (see
  // dailyBudgetPoints) rather than just the 12 month-end totals, so an
  // item with a Day of the month set lands on that exact day instead of
  // smearing evenly across its whole month. Cumulative from a (day 0, $0)
  // start so it shares the actual/forecast line's own origin.
  const budgetPoints = dailyBudgetPoints(BUDGETS, year, monthEnds);

  const actualPoints = [[0,0]];
  const forecastPoints = [];
  let todayCount = null;
  if (cmi != null){
    // Daily net, keyed by day-of-year count. Expenses rows carry their raw
    // (negative) CSV amount and Income rows their raw positive amount — see
    // aggregate() — so summing both types directly equals income-minus-
    // expenses for that day without re-deriving the subtraction.
    const dailyNet = new Map();
    DATA.transactions.forEach(t=>{
      if (t.type !== 'Income' && t.type !== 'Expenses') return;
      const d = new Date(t.date+'T00:00:00');
      const dc = dayOfYearEnd(year, d.getMonth(), d.getDate());
      dailyNet.set(dc, (dailyNet.get(dc)||0) + t.amount);
    });
    todayCount = dayOfYearEnd(year, cmi, DATA.currentDay);
    const prevMonthEndCount = cmi === 0 ? 0 : monthEnds[cmi-1];
    let running = 0;
    let cumAtPrevMonthEnd = 0;
    for (let dc=1; dc<=todayCount; dc++){
      running += dailyNet.get(dc) || 0;
      if (dc === prevMonthEndCount) cumAtPrevMonthEnd = running;
      actualPoints.push([dc, Math.round(running*100)/100]);
    }

    // Forecast — the same blend the Forecast pill uses elsewhere: actual
    // for months already past, this month's blended flat+per-diem
    // forecast, and plan for every month still ahead.
    const incomeProjected = projectedMonthly(DATA.income, ROLL.incomeTotalMonthly, ROLL.incomeTotalFlatCmi, ROLL.incomeTotalPerDiemRemainingCmi);
    const expenseProjected = projectedMonthly(DATA.expenses, ROLL.expenseTotalMonthly, ROLL.expenseTotalFlatCmi, ROLL.expenseTotalPerDiemRemainingCmi);
    const netProjected = incomeProjected.map((v,i)=> Math.round((v-expenseProjected[i])*100)/100);

    forecastPoints.push([todayCount, Math.round(running*100)/100]);
    const monthToDateActual = running - cumAtPrevMonthEnd;
    forecastRemainingDailyPoints(BUDGETS, year, monthEnds, cmi, DATA.currentDay, netProjected[cmi], monthToDateActual)
      .forEach(([dc,delta])=>forecastPoints.push([dc, Math.round((running+delta)*100)/100]));
  }

  // An optional user-entered balance (set from the status bar's Cash
  // Balance chip — see openCashBalanceModal/renderCashBalanceChip) re-
  // baselines every series from "cumulative net since Jan 1" into an
  // actual cash balance: a single constant offset
  // (the entered balance minus what Actual alone computes for that same
  // day) applied uniformly to Budgeted, Actual, and Forecast alike, so all
  // three stay comparable on one absolute-dollar scale rather than Actual
  // jumping to real-world numbers while Budgeted stays anchored near $0.
  if (cashBalance && cashBalanceEnabled && cmi != null){
    const balanceOffset = Math.round((cashBalance.amount - valueAtDay(actualPoints, cashBalance.dayCount)) * 100) / 100;
    if (balanceOffset){
      const shift = arr => arr.forEach(p => { p[1] = Math.round((p[1]+balanceOffset)*100)/100; });
      shift(budgetPoints); shift(actualPoints); shift(forecastPoints);
    }
  }

  // The 4-Week view is a zoom, not a different metric — same cumulative
  // Budgeted/Actual/Forecast series as the full year, just a narrower
  // [viewStart,viewEnd] window on the same day-of-year x-axis. Centered on
  // today (14 days back, 14 forward) so both the recent trend and the
  // near-term forecast stay visible together, the window's defining
  // feature over just the trailing 4 weeks on their own; shifted (not
  // truncated) to stay 28 days wide even when today sits near either end
  // of the year.
  let viewStart = 0, viewEnd = totalDays;
  if (range === '4w'){
    viewStart = todayCount - 13;
    viewEnd = todayCount + 14;
    if (viewStart < 0){ viewEnd += -viewStart; viewStart = 0; }
    if (viewEnd > totalDays){ viewStart -= (viewEnd - totalDays); viewEnd = totalDays; }
    viewStart = Math.max(0, viewStart);
  }
  const viewBudget = clipToWindow(budgetPoints, viewStart, viewEnd);
  const viewActual = clipToWindow(actualPoints, viewStart, viewEnd);
  const viewForecast = clipToWindow(forecastPoints, viewStart, viewEnd);

  const plotHost = document.createElement('div');
  plotHost.className = 'year-chart-plot';
  wrap.appendChild(plotHost);

  // Hover tooltip — a plain HTML overlay (not SVG) so its text can reflow
  // and its own box can be measured/repositioned without fighting the
  // viewBox's coordinate system. Parented to plotHost (position:relative,
  // no padding of its own — see .year-chart-plot), not wrap, so its
  // left/top land in exactly the same coordinate frame draw()'s own
  // xFor/yFor use; wrap's padding and head above plotHost would otherwise
  // throw the two off by however much space those take up. draw() clears
  // plotHost on every redraw (a resize), so it re-appends the tooltip right
  // after creating the new <svg>, and always hides it first — the hovered
  // element it was bound to is gone the instant the old <svg> is replaced.
  const tooltip = document.createElement('div');
  tooltip.className = 'year-chart-tooltip';

  const H = 280, padL = 56, padR = 16, padT = 20, padB = 28;
  const allVals = [...viewBudget, ...viewActual, ...viewForecast].map(p=>p[1]);
  const { yMin, yMax, step } = niceAxis(allVals);
  const svgNS = 'http://www.w3.org/2000/svg';

  function draw(){
    // renderMid() clears the whole mid panel (including this chart's own
    // wrap) on every navigation away from Charts, without disconnecting
    // this ResizeObserver first — it can still fire once more right after,
    // reporting the now-detached wrap's collapsed (0-width) layout. Bail
    // out rather than measure that: plotHost.getBoundingClientRect().width
    // would read 0, clamp to 1, and produce a negative innerW fed straight
    // into an SVG <rect>'s width attribute.
    if (!plotHost.isConnected) return;
    plotHost.innerHTML = '';
    tooltip.style.opacity = 0;
    const svg = document.createElementNS(svgNS,'svg');
    svg.setAttribute('class','year-chart-svg');
    plotHost.appendChild(svg);
    plotHost.appendChild(tooltip);
    const W = Math.max(1, Math.round(svg.getBoundingClientRect().width));
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    const innerW = W - padL - padR, innerH = H - padT - padB;
    const xFor = dc => padL + innerW * (dc-viewStart)/(viewEnd-viewStart);
    const yFor = v => padT + innerH - innerH * (v-yMin)/(yMax-yMin);

    const stepCount = Math.round((yMax-yMin)/step);
    for (let s=0; s<=stepCount; s++){
      const v = yMin + step*s;
      const y = yFor(v);
      const isBaseline = Math.abs(v) < step*1e-6;
      const line = document.createElementNS(svgNS,'line');
      line.setAttribute('x1',padL); line.setAttribute('x2',W-padR);
      line.setAttribute('y1',y); line.setAttribute('y2',y);
      line.setAttribute('class','year-chart-grid'+(isBaseline?' baseline':''));
      svg.appendChild(line);
      const label = document.createElementNS(svgNS,'text');
      label.setAttribute('x', padL-8);
      label.setAttribute('y', y+4);
      label.setAttribute('text-anchor','end');
      label.setAttribute('class','year-chart-axis-label num');
      label.textContent = isBaseline ? '0' : fmtAxis(v);
      svg.appendChild(label);
    }

    // X-axis labels: month names spanning the full year, or — zoomed into
    // the 4-week window, where a month name would be meaningless — a tick
    // every 7 days (viewStart, viewEnd, and the 3 week boundaries between
    // them, always landing evenly since the window is always exactly 28
    // days wide — see its construction above).
    if (range === '4w'){
      for (let dc=viewStart; dc<=viewEnd; dc+=7){
        const { month, day } = dateFromDayCount(monthEnds, dc);
        const t = document.createElementNS(svgNS,'text');
        t.setAttribute('x', xFor(dc));
        t.setAttribute('y', H-8);
        t.setAttribute('text-anchor','middle');
        t.setAttribute('class','year-chart-axis-label');
        t.textContent = `${MONTHS[month]} ${day}`;
        svg.appendChild(t);
      }
    } else {
      for (let i=0;i<12;i++){
        const x = xFor(monthEnds[i] - daysInMonth(year,i)/2);
        const t = document.createElementNS(svgNS,'text');
        t.setAttribute('x', x);
        t.setAttribute('y', H-8);
        t.setAttribute('text-anchor','middle');
        t.setAttribute('class','year-chart-axis-label');
        t.textContent = MONTHS[i];
        svg.appendChild(t);
      }
    }

    function drawLine(points, cls, dashed){
      const poly = document.createElementNS(svgNS,'polyline');
      poly.setAttribute('points', points.map(([dc,v])=>`${xFor(dc)},${yFor(v)}`).join(' '));
      poly.setAttribute('class','year-chart-line '+cls+(dashed?' dashed':''));
      svg.appendChild(poly);
      return poly;
    }
    drawLine(viewBudget, 'budget');
    if (viewActual.length > 1) drawLine(viewActual, 'actual');
    if (viewForecast.length > 1) drawLine(viewForecast, 'actual', true);

    // Today marker — where the solid Actual line hands off to the dotted
    // Forecast. Uses the real (unclipped) forecastPoints value rather than
    // viewForecast's own first point — identical whenever today falls
    // inside the view (always, by construction) but keeps this tied to
    // "today" specifically rather than "wherever the view happens to crop
    // Forecast's own start".
    if (cmi != null && todayCount >= viewStart && todayCount <= viewEnd){
      const [dc, v] = forecastPoints[0];
      const dot = document.createElementNS(svgNS,'circle');
      dot.setAttribute('cx', xFor(dc)); dot.setAttribute('cy', yFor(v));
      dot.setAttribute('r', 4);
      dot.setAttribute('class','year-chart-today-dot');
      svg.appendChild(dot);
      // The 4-week view straddles today meaningfully (recent actuals on
      // one side, near-term forecast on the other) — a full-height guide
      // makes that split obvious at a glance, the way it already is in the
      // full-year view just from Forecast's dashing kicking in. Skipped
      // there since 365 days of guide would just be clutter next to a dot
      // that's already easy to spot.
      if (range === '4w'){
        const todayLine = document.createElementNS(svgNS,'line');
        todayLine.setAttribute('x1', xFor(dc)); todayLine.setAttribute('x2', xFor(dc));
        todayLine.setAttribute('y1', padT); todayLine.setAttribute('y2', padT+innerH);
        todayLine.setAttribute('class','year-chart-today-line');
        svg.appendChild(todayLine);
      }
    }

    // Hover: a vertical guide at the nearest day under the pointer, a dot
    // on each line at that day (Budgeted always; Actual/Forecast too,
    // whichever one covers that day — see valueAtDay), and a small tooltip
    // naming the date and both values. overlay only spans the plot's inner
    // area (not the axis-label padding), so hovering a label doesn't also
    // trigger it.
    const overlay = document.createElementNS(svgNS,'rect');
    overlay.setAttribute('x',padL); overlay.setAttribute('y',padT);
    overlay.setAttribute('width', innerW); overlay.setAttribute('height', innerH);
    overlay.setAttribute('class','year-chart-overlay');
    svg.appendChild(overlay);

    const hoverLine = document.createElementNS(svgNS,'line');
    hoverLine.setAttribute('y1', padT); hoverLine.setAttribute('y2', padT+innerH);
    hoverLine.setAttribute('class','year-chart-hover-line');
    svg.appendChild(hoverLine);
    const budgetDot = document.createElementNS(svgNS,'circle');
    budgetDot.setAttribute('r', 4);
    budgetDot.setAttribute('class','year-chart-hover-dot budget');
    svg.appendChild(budgetDot);
    const actualDot = document.createElementNS(svgNS,'circle');
    actualDot.setAttribute('r', 4);
    actualDot.setAttribute('class','year-chart-hover-dot actual');
    svg.appendChild(actualDot);

    function dayCountAt(e){
      const pt = svg.createSVGPoint();
      pt.x = e.clientX; pt.y = e.clientY;
      const loc = pt.matrixTransform(svg.getScreenCTM().inverse());
      const raw = Math.round(viewStart + ((loc.x - padL) / innerW) * (viewEnd-viewStart));
      return Math.max(Math.max(1,viewStart), Math.min(viewEnd, raw));
    }
    function showAt(dc){
      const x = xFor(dc);
      hoverLine.setAttribute('x1', x); hoverLine.setAttribute('x2', x);
      hoverLine.style.opacity = 1;

      const budgetVal = valueAtDay(budgetPoints, dc);
      budgetDot.setAttribute('cx', x); budgetDot.setAttribute('cy', yFor(budgetVal));
      budgetDot.style.opacity = 1;

      // Actual covers every day through today; Forecast picks up from
      // there through year-end (see renderYearNetChart above) — whichever
      // applies to the hovered day also names the tooltip's second row.
      let actualLabel = null, actualVal = null;
      if (cmi != null){
        actualLabel = dc <= todayCount ? 'Actual' : 'Forecast';
        actualVal = valueAtDay(dc <= todayCount ? actualPoints : forecastPoints, dc);
      }
      if (actualVal != null){
        actualDot.setAttribute('cx', x); actualDot.setAttribute('cy', yFor(actualVal));
        actualDot.style.opacity = 1;
      } else {
        actualDot.style.opacity = 0;
      }

      const { month, day } = dateFromDayCount(monthEnds, dc);
      tooltip.innerHTML =
        `<div class="year-chart-tooltip-date">${MONTHS[month]} ${day}, ${year}</div>` +
        (actualVal != null ? `<div class="year-chart-tooltip-row"><span class="year-chart-tooltip-label accent">${actualLabel}</span><span class="num ${signCls(actualVal)}">${fmt(actualVal)}</span></div>` : '') +
        `<div class="year-chart-tooltip-row"><span class="year-chart-tooltip-label">Budgeted</span><span class="num budget">${fmt(budgetVal)}</span></div>`;
      tooltip.style.opacity = 1;
      // Flips to the guide's left whenever it'd otherwise overflow the
      // card's right edge — tooltip.offsetWidth only has a real value once
      // it's in the document with real content, both true by this point.
      const tipW = tooltip.offsetWidth;
      tooltip.style.left = (x + tipW + 16 > W ? x - tipW - 12 : x + 12) + 'px';
      tooltip.style.top = padT + 'px';
    }
    function hide(){
      hoverLine.style.opacity = 0;
      budgetDot.style.opacity = 0;
      actualDot.style.opacity = 0;
      tooltip.style.opacity = 0;
    }
    overlay.addEventListener('pointermove', (e)=> showAt(dayCountAt(e)));
    overlay.addEventListener('pointerleave', hide);
  }
  draw();

  // ResizeObserver rather than a window 'resize' listener — see the
  // matching comment on renderTransactionsChart, same reasoning applies
  // here (the mid panel's width also changes when the right panel
  // expands/collapses).
  host._chartResizeObserver = new ResizeObserver(draw);
  host._chartResizeObserver.observe(wrap);
}

function selectSub(sub){
  if (selectedSub && sub.kind===selectedSub.kind && sub.subcategory===selectedSub.subcategory &&
      sub.category===selectedSub.category){
    selectedSub = null; // toggle off
  } else {
    selectedSub = sub;
  }
  renderMid();
  renderRight();
}

/* ============================================================
   BUDGET EDITOR — mid-panel UI. A distinct mode (like search): while
   active it fully replaces the mid/right panel content. The table itself
   mirrors the read-only Year table's Net/Income/Spending layout (see
   renderYearTable) so the two always look and align the same way, but
   every category/subcategory row is editable in place and a category's
   chevron is always visible (not hover-only) since, while editing, you
   need the expand affordance to always be legible. Selecting a
   subcategory row shows its line items — the only place amounts/frequency
   are actually edited — in the right panel instead of inline, since the
   month-by-month table has no room for that; see renderBudgetItemRow.
   Renaming a category or subcategory patches just its own name cell in
   place (see the name-input handlers in renderBudgetTable) so typing
   doesn't lose focus on every keystroke; adding/removing a category or
   subcategory, or adding/editing/removing a line item (always via the
   Add/Edit line item modal — see openEditDraftItemModal), rebuilds the
   whole table (renderMid()) instead, since row DOM has to change shape
   anyway.
   ============================================================ */
function renderBudgetEditor(mid){
  const header = document.createElement('div');
  header.className = 'budget-editor-header';
  const hasSaved = budgetHasSavedContent();
  const title = document.createElement('div');
  title.className = 'budget-editor-title';
  title.textContent = hasSaved ? 'Edit Budget' : 'Create Budget';
  header.appendChild(title);

  const actions = document.createElement('div');
  actions.className = 'budget-editor-actions';

  // Import CSV sits beside Cancel/Save as a third header action rather than
  // its own toolbar row — it's a starting-point convenience for the draft,
  // not a distinct step in the Cancel/Save flow. Only offered when creating
  // a brand-new budget (no saved content yet) — once a budget exists,
  // importing last year's CSV into an in-progress edit would clobber
  // categories/subcategories the user is deliberately editing rather than
  // just seeding an empty draft.
  if (!hasSaved){
    const importLabel = document.createElement('label');
    importLabel.className = 'file-btn ghost';
    importLabel.textContent = 'Import CSV';
    const importInput = document.createElement('input');
    importInput.type = 'file';
    importInput.accept = '.csv';
    importInput.multiple = true;
    importLabel.appendChild(importInput);
    importInput.addEventListener('change', async (e)=>{
      const fileList = Array.from(e.target.files || []);
      if (!fileList.length) return;
      const files = await Promise.all(fileList.map(f => f.text().then(text=>({name:f.name, text}))));
      importLastYearCSVIntoDraft(files);
      e.target.value = '';
    });
    actions.appendChild(importLabel);
  }

  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'file-btn ghost';
  cancelBtn.type = 'button';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.addEventListener('click', ()=>{
    if (budgetDraftUnchanged() || confirm('Discard changes to this budget?')) cancelBudgetEdit();
  });
  actions.appendChild(cancelBtn);

  const saveBtn = document.createElement('button');
  saveBtn.className = 'file-btn primary';
  saveBtn.type = 'button';
  saveBtn.textContent = 'Apply changes';
  saveBtn.disabled = budgetDraftUnchanged();
  saveBtn.addEventListener('click', saveBudgetEdit);
  actions.appendChild(saveBtn);
  budgetSaveBtnEl = saveBtn;

  header.appendChild(actions);
  mid.appendChild(header);

  const body = document.createElement('div');
  body.className = 'budget-editor-body';
  body.appendChild(wrapScroll(renderBudgetTable()));
  mid.appendChild(body);
}

// Builds the name+delete <td> shared by category and subcategory rows —
// an editable name input (blends into plain text at rest, same as the old
// card editor's .budget-name-input) plus a delete icon-button that only
// takes up space on row hover (row-delete-wrap), so it never disturbs the
// column's fixed width. `arrow` is the category row's always-visible
// chevron element, or null for a (leaf) subcategory row.
function budgetNameCell({ value, placeholder, isSub, arrow, onNameInput, onDelete, deleteTitle, hideDelete }){
  const td = document.createElement('td');
  const catname = document.createElement('span');
  catname.className = 'catname';
  if (arrow) catname.appendChild(arrow);
  const nameInput = document.createElement('input');
  nameInput.className = 'budget-name-input' + (isSub ? ' sub' : '');
  nameInput.placeholder = placeholder;
  nameInput.value = value;
  nameInput.addEventListener('click', e=>e.stopPropagation());
  nameInput.addEventListener('input', onNameInput);
  catname.appendChild(nameInput);
  // A not-yet-real pending row (see buildGroup's trailing sub-row) has
  // nothing to delete yet, so it skips the delete button entirely rather
  // than wiring one up to a no-op.
  if (!hideDelete){
    const delWrap = document.createElement('span');
    delWrap.className = 'row-delete-wrap';
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'icon-btn delete-btn';
    delBtn.title = deleteTitle;
    delBtn.innerHTML = DELETE_ICON_SVG;
    delBtn.addEventListener('click', (e)=>{ e.stopPropagation(); onDelete(); });
    delWrap.appendChild(delBtn);
    catname.appendChild(delWrap);
  }
  td.appendChild(catname);
  return { td, nameInput };
}

function budgetNumCells(monthly, total){
  const cells = monthly.map(v=>`<td class="num">${fmt(v)}</td>`).join('');
  return cells + `<td class="num">${fmt(total)}</td>`;
}

// Finds the category/subcategory name input `el` belongs to (real or
// pending, category-level or subcategory-level) and returns a function
// that re-locates the *equivalent* input in a freshly-rendered mid panel
// — used to restore focus onto a click target that a pending row's commit
// is about to rebuild out from under the browser's own pending focus
// change. Returns null for anything else (a button, an input elsewhere in
// the app, or nothing at all), which just leaves that focus change alone.
function locateBudgetNameInput(el){
  if (!el || !el.classList || !el.classList.contains('budget-name-input')) return null;
  const tr = el.closest('tr');
  if (!tr) return null;
  const pending = tr.classList.contains('pending');
  if (tr.classList.contains('sub-row')){
    const catId = tr.dataset.catId;
    const sel = pending
      ? `tr.sub-row.pending[data-cat-id="${catId}"] .budget-name-input`
      : `tr.sub-row[data-sub-id="${tr.dataset.subId}"] .budget-name-input`;
    return (root)=>root.querySelector(sel);
  }
  if (tr.classList.contains('cat-row')){
    const sel = pending
      ? `tr.cat-row.pending[data-kind="${tr.dataset.kind}"] .budget-name-input`
      : `tr.cat-row[data-cat-id="${tr.dataset.catId}"]:not(.pending) .budget-name-input`;
    return (root)=>root.querySelector(sel);
  }
  return null;
}

// Floating suggestion list for a pending category/subcategory name input
// — appended to <body> and positioned with `position:fixed` over the
// input's own on-screen rect (a "portal", same reasoning as the add-item
// modal being body-appended rather than nested in the panel: .table-
// scroll's overflow — see its own comment — would otherwise clip a
// dropdown taller than the remaining visible table area). Shows whatever
// `getSuggestions()` currently returns on focus, re-filtered by the
// input's own value (case-insensitive substring) on every keystroke;
// picking one calls `onPick(name)` rather than writing the value here
// directly, so the caller (bindPendingCommit) can commit it exactly like
// an Enter/Tab keypress would. Clicking an option is a mousedown on a
// plain, non-focusable div — without preventDefault, the browser would
// still blur the input first (committing whatever partial text is
// currently typed, not the option chosen), so that default is
// suppressed and the input never actually loses focus.
function bindTypeahead(input, getSuggestions){
  let listEl = null;
  function close(){
    if (listEl){ listEl.remove(); listEl = null; }
  }
  function render(){
    const q = input.value.trim().toLowerCase();
    const options = getSuggestions().filter(name=>name.toLowerCase().includes(q));
    if (!options.length){ close(); return; }
    if (!listEl){
      listEl = document.createElement('div');
      listEl.className = 'typeahead-list';
      document.body.appendChild(listEl);
    } else {
      listEl.innerHTML = '';
    }
    options.forEach(name=>{
      const opt = document.createElement('div');
      opt.className = 'typeahead-option';
      opt.textContent = name;
      opt.addEventListener('mousedown', (e)=>{
        e.preventDefault();
        close();
        input.dispatchEvent(new CustomEvent('typeahead-pick', { detail: name }));
      });
      listEl.appendChild(opt);
    });
    const r = input.getBoundingClientRect();
    // Left unset otherwise, the list shrink-to-fits its content up to a
    // 24rem cap (see .typeahead-list) rather than matching the (much
    // narrower) input it hangs off of. Only tightened here when even that
    // wouldn't fit before the viewport's right edge.
    listEl.style.left = r.left + 'px';
    const remPx = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    const viewportMax = document.documentElement.clientWidth - r.left - 8;
    listEl.style.maxWidth = Math.min(24 * remPx, viewportMax) + 'px';

    // Vertical placement: below the input by default (matching its own
    // CSS max-height of 180px), but flipped above it when the input sits
    // too close to the bottom of the viewport to fit that — e.g. a
    // pending row near the bottom of the visible table — and there's more
    // room above than below. Either way the list's own max-height is
    // capped to whatever room that side actually has, so it's scrollable
    // rather than spilling off-screen if a lot of options match.
    const gap = 4, preferredHeight = 180, minHeight = 60;
    const spaceBelow = window.innerHeight - r.bottom - gap;
    const spaceAbove = r.top - gap;
    const openAbove = spaceBelow < preferredHeight && spaceAbove > spaceBelow;
    if (openAbove){
      listEl.style.top = 'auto';
      listEl.style.bottom = (window.innerHeight - r.top + gap) + 'px';
      listEl.style.maxHeight = Math.max(minHeight, Math.min(preferredHeight, spaceAbove)) + 'px';
    } else {
      listEl.style.bottom = 'auto';
      listEl.style.top = (r.bottom + gap) + 'px';
      listEl.style.maxHeight = Math.max(minHeight, Math.min(preferredHeight, spaceBelow)) + 'px';
    }
  }
  input.addEventListener('focus', render);
  input.addEventListener('input', render);
  input.addEventListener('blur', close);
}

// Wires a pending row's name input so committing it doesn't depend on
// any one specific key — Enter, Tab, or simply clicking/tabbing away
// (blur) all commit it, as long as there's a non-blank name typed;
// leaving it blank just lets focus move on normally, nothing committed.
// `commit(name)` does the actual draft mutation (push the new category/
// subcategory, select it if applicable) and returns the id of the
// category whose pending row should get focus next — but that auto-focus
// only actually happens for Enter/Tab, matching the existing keyboard-
// driven flow of rapid sequential entry. A blur commits the row without
// forcing focus anywhere new — *unless* the blur happened because the
// user clicked straight into another category/subcategory name field, in
// which case that field would normally receive focus next regardless, and
// our rebuild of the table (which replaces it with an equivalent new
// element) shouldn't be what stops that from happening. Enter/Tab and the
// resulting blur (rebuilding the DOM removes this input) can both fire
// for the same keypress, so `committed` makes sure the commit itself only
// happens once either way. `getSuggestions`, if given, adds a typeahead
// of category/subcategory names loaded transactions already establish
// that aren't in the budget yet (see bindTypeahead) — picking one commits
// it immediately, same as pressing Enter after typing it out by hand.
function bindPendingCommit(input, commit, getSuggestions){
  let committed = false;
  function tryCommit(focusNext, refocus){
    if (committed) return;
    const name = input.value;
    if (!name.trim()) return;
    committed = true;
    const catId = commit(name);
    if (focusNext) budgetFocusPending = { catId };
    renderMid(); renderRight();
    if (!focusNext && refocus){
      const el = refocus(document.getElementById('midPanel'));
      if (el) el.focus();
    }
  }
  input.addEventListener('keydown', (e)=>{
    if (e.key !== 'Enter' && e.key !== 'Tab') return;
    // Only preempt the key's default action (Enter's implicit submit,
    // Tab's focus-to-next-element) when there's actually something to
    // commit — a blank pending row lets Tab fall through to normal
    // browser focus navigation instead.
    if (input.value.trim()) e.preventDefault();
    tryCommit(true);
  });
  input.addEventListener('blur', (e)=>tryCommit(false, locateBudgetNameInput(e.relatedTarget)));
  if (getSuggestions){
    bindTypeahead(input, getSuggestions);
    input.addEventListener('typeahead-pick', (e)=>{
      input.value = e.detail;
      tryCommit(true);
    });
  }
}

// Trailing pending category row — sits at the bottom of a whole Income/
// Spending group, styled and laid out exactly like a real (but blank)
// category row, complete with the always-visible chevron for alignment.
// Same mechanism as buildGroup's pending subcategory row: it has no id of
// its own and isn't in the draft yet; typing into it just types, and
// pressing Enter is what commits it as a real top-level category (added
// to `list`, opened). Focus then lands in *that* category's own pending
// subcategory row (see budgetFocusPending) rather than back on this
// group's next pending category row — naming a category flows straight
// into naming its first subcategory. Unlike the nested pending row,
// there's no "named" gating here — nothing above a top-level category to
// withhold it on.
function buildPendingCatRow(kind, list){
  const label = `New ${kind} category`;
  const tr = document.createElement('tr');
  tr.className = 'cat-row nested pending';
  tr.dataset.kind = kind; // lets locateBudgetNameInput re-find this row's
                          // input by group after a blur-triggered re-render
  const arrow = document.createElement('span');
  arrow.className = 'arrow';
  arrow.innerHTML = `<img src="icons/chevron-right.svg" alt="">`;
  const { td, nameInput } = budgetNameCell({
    value: '', placeholder: label, arrow, hideDelete: true,
    onNameInput: ()=>{},
  });
  bindPendingCommit(nameInput, (name)=>{
    const cat = { id: nextBudgetId(), name, subcategories: [] };
    list.push(cat);
    budgetOpenCats.add(cat.id);
    return cat.id; // Enter/Tab land focus in this category's own pending
                   // subcategory row — naming a category is almost always
                   // immediately followed by naming its first subcategory.
  }, ()=>{
    // Transaction-established categories of this Type not already in the
    // draft — same source draftCategoriesFor merges in, just without the
    // categories the draft already has (those don't need suggesting).
    const txCats = kind === 'income' ? DATA.incomeSubcats : DATA.categories;
    const existingNames = new Set(list.map(c=>c.name));
    return txCats.map(c=>c.name).filter(name=>!existingNames.has(name));
  });
  tr.appendChild(td);
  tr.insertAdjacentHTML('beforeend', budgetNumCells(new Array(12).fill(0), 0));
  return tr;
}

/* ---- Budget editor table (Net/Income/Spending, editable) ---- */
function renderBudgetTable(){
  const table = document.createElement('table');
  table.className = 'ledger ledger-year ledger-grouped budget-editor-ledger';
  const thead = document.createElement('thead');
  thead.innerHTML = `<tr><th></th>${MONTHS.map(m=>`<th>${m}</th>`).join('')}<th>Total</th></tr>`;
  table.appendChild(thead);
  const tbody = document.createElement('tbody');
  table.appendChild(tbody);

  // Builds one Income or Spending group's rows: a bold category row per
  // draft category (always-visible chevron, editable name, delete-on-
  // hover), its subcategory rows nested underneath when open (selectable —
  // clicking one shows its line items in the right panel), a trailing
  // blank/pending subcategory row that turns into a real one as soon as
  // you start typing a name into it (see the pending row below — no
  // separate "add subcategory" button to click first), and monthly/grand
  // totals rolled up from budgetCatDisplayMonthly regardless of whether
  // the category is currently open.
  function buildGroup(kind, list){
    const monthTotals = new Array(12).fill(0);
    let grandTotal = 0;
    const rows = [];
    const label = kind === 'income' ? 'Income source name' : 'Category name';

    list.forEach(cat=>{
      const monthly = budgetCatDisplayMonthly(cat, kind);
      monthly.forEach((v,i)=>monthTotals[i]+=v);
      const total = monthly.reduce((a,b)=>a+b,0);
      grandTotal += total;

      const isOpen = budgetOpenCats.has(cat.id);
      const tr = document.createElement('tr');
      tr.className = 'cat-row nested';
      tr.dataset.catId = cat.id;
      const arrow = document.createElement('span');
      arrow.className = 'arrow' + (isOpen ? ' open' : '');
      arrow.innerHTML = `<img src="icons/chevron-right.svg" alt="">`;
      const { td } = budgetNameCell({
        value: cat.name, placeholder: label, arrow,
        onNameInput: (e)=>{
          cat.name = e.target.value;
          syncBudgetSaveButton();
          // Live-update the pending subcategory row's visibility and
          // "New {category}" placeholder as the category is named/renamed,
          // without a full renderMid() (which would drop focus out of this
          // input on every keystroke).
          const pendingRow = tbody.querySelector(`tr.sub-row.pending[data-cat-id="${cat.id}"]`);
          if (pendingRow){
            pendingRow.classList.toggle('named', !!cat.name.trim());
            const pendingInput = pendingRow.querySelector('.budget-name-input');
            if (pendingInput) pendingInput.placeholder = `New ${cat.name.trim()}`;
          }
        },
        onDelete: ()=>{
          const kindLabel = kind === 'income' ? 'income source' : 'category';
          if (!confirm(`Delete ${kindLabel} "${cat.name || '(unnamed)'}" and all its subcategories?`)) return;
          if (kind === 'income') budgetDraft.income = budgetDraft.income.filter(c=>c.id!==cat.id);
          else budgetDraft.expenses = budgetDraft.expenses.filter(c=>c.id!==cat.id);
          if (budgetSelection && budgetSelection.catId === cat.id) budgetSelection = null;
          renderMid(); renderRight();
        },
        deleteTitle: kind === 'income' ? 'Delete income source' : 'Delete category',
      });
      tr.appendChild(td);
      tr.insertAdjacentHTML('beforeend', budgetNumCells(monthly, total));
      tr.addEventListener('click', ()=>{
        if (budgetOpenCats.has(cat.id)) budgetOpenCats.delete(cat.id); else budgetOpenCats.add(cat.id);
        renderMid();
      });
      rows.push(tr);

      cat.subcategories.forEach(sub=>{
        const subMonthly = budgetSubDisplayMonthly(sub, kind);
        const subTotal = subMonthly.reduce((a,b)=>a+b,0);
        const isSel = !!(budgetSelection && budgetSelection.kind===kind && budgetSelection.subId===sub.id);
        const sr = document.createElement('tr');
        sr.className = 'sub-row' + (isOpen ? ' open' : '') + (isSel ? ' selected' : '');
        sr.dataset.subId = sub.id;
        const { td: subTd } = budgetNameCell({
          value: sub.name, placeholder: 'Subcategory name', isSub: true,
          onNameInput: (e)=>{ sub.name = e.target.value; syncBudgetSaveButton(); },
          onDelete: ()=>{
            if (!confirm(`Delete "${sub.name || '(unnamed)'}"?`)) return;
            cat.subcategories = cat.subcategories.filter(s=>s.id!==sub.id);
            if (budgetSelection && budgetSelection.subId === sub.id) budgetSelection = null;
            renderMid(); renderRight();
          },
          deleteTitle: 'Delete subcategory',
        });
        sr.appendChild(subTd);
        sr.insertAdjacentHTML('beforeend', budgetNumCells(subMonthly, subTotal));
        sr.addEventListener('click', (e)=>{
          e.stopPropagation();
          selectBudgetSub({ kind, catId: cat.id, subId: sub.id });
        });
        rows.push(sr);
      });

      // Trailing pending row: looks and sits exactly like a subcategory
      // row, but isn't one yet — it has no id of its own and isn't in
      // cat.subcategories. Typing into it just types, same as any text
      // input; pressing Enter is what commits it (added to the draft as a
      // real subcategory), at which point a fresh pending row takes its
      // place and gets focus, ready for the next one. A new pending row
      // never appears before that — there's only ever one open "build"
      // slot per category at a time. Hidden until the category itself has
      // a name, same reasoning as the old add-subcategory button: no
      // ambiguous, unnamed category with subcategories already hanging
      // off it.
      const pendingRow = document.createElement('tr');
      pendingRow.className = 'sub-row pending' + (isOpen ? ' open' : '') + (cat.name.trim() ? ' named' : '');
      pendingRow.dataset.catId = cat.id;
      const { td: pendingTd, nameInput: pendingInput } = budgetNameCell({
        value: '', placeholder: `New ${cat.name.trim()}`, isSub: true, hideDelete: true,
        onNameInput: ()=>{},
      });
      bindPendingCommit(pendingInput, (name)=>{
        const sub = { id: nextBudgetId(), name, items: [] };
        cat.subcategories.push(sub);
        // Select the newly-committed subcategory (as if it had been
        // clicked) so its line items are right there in the right panel
        // to start filling in — this happens regardless of how the row
        // was committed, unlike the Enter/Tab-only focus-forwarding below.
        budgetSelection = { kind, catId: cat.id, subId: sub.id };
        return cat.id; // Enter/Tab land focus in the next pending row for
                        // this same category, ready for the next one.
      }, ()=>{
        // Transaction-established subcategories under a transaction
        // category matching this one *by name* (there's nothing else to
        // key off — this draft category may not even be transaction-
        // derived at all), minus whatever's already in the draft here.
        const txCats = kind === 'income' ? DATA.incomeSubcats : DATA.categories;
        const txCat = txCats.find(c=>c.name===cat.name);
        if (!txCat) return [];
        const existingNames = new Set(cat.subcategories.map(s=>s.name));
        return txCat.subcategories.map(s=>s.name).filter(name=>!existingNames.has(name));
      });
      pendingRow.appendChild(pendingTd);
      pendingRow.insertAdjacentHTML('beforeend', budgetNumCells(new Array(12).fill(0), 0));
      rows.push(pendingRow);
    });

    return { monthTotals, grandTotal, rows };
  }

  const incomeGroup = buildGroup('income', budgetDraft.income);
  const spendingGroup = buildGroup('expense', budgetDraft.expenses);

  // Net row — same markup/CSS as the read-only Year table's, permanently
  // non-interactive and non-collapsible.
  const netMonthTotals = incomeGroup.monthTotals.map((v,i)=>v - spendingGroup.monthTotals[i]);
  const netGrandTotal = incomeGroup.grandTotal - spendingGroup.grandTotal;
  const netRow = document.createElement('tr');
  netRow.className = 'net-row';
  netRow.innerHTML = `<td><span class="catname"><span class="arrow"><img src="icons/chevron-right.svg" alt=""></span><span class="cell-label">Net</span></span></td>` +
    netMonthTotals.map((v,i)=>`<td class="num ${signCls(v)}">${fmt(v)}</td>`).join('') +
    `<td class="num ${signCls(netGrandTotal)}">${fmt(netGrandTotal)}</td>`;
  tbody.appendChild(netRow);
  tbody.appendChild(groupGapRow(14));

  // Income/Spending header rows — bold and permanently expanded (no
  // collapse chevron at all while editing: budget-group-row zeroes the
  // arrow out exactly like the Net row, rather than hiding it until hover
  // like the read-only table's group-row).
  function groupHeaderRow(label, group, totalColorClass){
    const tr = document.createElement('tr');
    tr.className = 'budget-group-row';
    tr.innerHTML = `<td><span class="catname"><span class="arrow"><img src="icons/chevron-right.svg" alt=""></span><span class="cell-label">${label}</span></span></td>` +
      group.monthTotals.map(v=>`<td class="num">${fmt(v)}</td>`).join('') +
      `<td class="num ${totalColorClass}">${fmt(group.grandTotal)}</td>`;
    return tr;
  }

  tbody.appendChild(groupHeaderRow('Income', incomeGroup, 'group-total-income'));
  incomeGroup.rows.forEach(row=>tbody.appendChild(row));
  tbody.appendChild(buildPendingCatRow('income', budgetDraft.income));
  tbody.appendChild(groupGapRow(14));

  tbody.appendChild(groupHeaderRow('Spending', spendingGroup, 'group-total-spending'));
  spendingGroup.rows.forEach(row=>tbody.appendChild(row));
  tbody.appendChild(buildPendingCatRow('expense', budgetDraft.expenses));

  return table;
}

function selectBudgetSub(sel){
  if (budgetSelection && budgetSelection.kind===sel.kind && budgetSelection.catId===sel.catId && budgetSelection.subId===sel.subId){
    budgetSelection = null;
  } else {
    budgetSelection = sel;
  }
  renderMid();
  renderRight();
}

// Editable line-item row — label/frequency/amount inputs plus a remove
// button. Lives only in the right panel now (see renderBudgetSelectionPanel
// below), for whichever subcategory is currently selected in the table.
// Plain-English "amount · frequency [· links]" summary shown on a draft
// item's row (see renderBudgetItemRow) — everything else about the item is
// only visible/editable via the Add/Edit line item modal now.
// A per-month array amount's non-zero entries — a month left at 0 (see the
// Amount field's "Enter amounts per month" hint in openAddBudgetItemModal)
// doesn't apply, so it shouldn't count toward either how many months this
// item spans or what its average month looks like (see budgetItemFreqText/
// budgetItemAmountText below).
function budgetItemActiveMonthAmounts(amounts){
  return amounts.filter(v=>Number(v)||0);
}
// "1st"/"2nd"/"3rd"/"4th"... for the Day of the month note below — the
// 11th-13th exception is why this can't just switch on the last digit.
function ordinalDay(n){
  const suffixes = ['th','st','nd','rd'];
  const v = n % 100;
  return n + (suffixes[(v-20)%10] || suffixes[v] || suffixes[0]);
}
function budgetItemFreqText(item){
  const day = item.dayOfMonth;
  if (Array.isArray(item.amount)){
    const activeIndices = item.amount.map((v,i)=>Number(v)?i:-1).filter(i=>i!==-1);
    if (activeIndices.length === 12) return day ? `${ordinalDay(day)} of every month` : 'Every month';
    // A single active month reads as a specific date ("March 5") once a day
    // is set, same as the freq-coded one-time-item case below.
    if (activeIndices.length === 1 && day) return `${MONTHS_FULL[activeIndices[0]]} ${day}`;
    const list = activeIndices.map(i=>MONTHS[i]).join(', ');
    return day ? `${ordinalDay(day)} of ${list}` : list;
  }
  const codes = freqMonthCodes(item.freq);
  if (codes === null) return day ? `${ordinalDay(day)} of every month` : 'Every month';
  const indices = codes.map(c=>MONTH_ABBR.indexOf(c)).sort((a,b)=>a-b);
  // A single month reads as "January only" (a one-time item) — or, once a
  // Day of the month is set, as a specific date ("March 5") instead, the
  // "only" no longer needed since the date itself already reads as one-off.
  // A set of several reads as a plain abbreviated comma list — one item
  // spanning just those months (see openAddBudgetItemModal's Months
  // picker) — prefixed with the day ("23rd of Jan, Feb, Mar") when set,
  // rather than repeating it (or "only") for each.
  if (indices.length === 1){
    const idx = indices[0];
    if (day) return `${idx !== -1 ? MONTHS_FULL[idx] : codes[0]} ${day}`;
    return (idx !== -1 ? MONTHS_FULL[idx] : codes[0]) + ' only';
  }
  const list = indices.map(idx=>idx!==-1 ? MONTHS[idx] : '?').join(', ');
  return day ? `${ordinalDay(day)} of ${list}` : list;
}
function budgetItemAmountText(item){
  if (Array.isArray(item.amount)){
    const active = budgetItemActiveMonthAmounts(item.amount);
    const avg = active.length ? active.reduce((a,b)=>a+Number(b),0) / active.length : 0;
    return `${fmt(Math.abs(avg))} avg`;
  }
  const perDiem = isPerDiemItem(item);
  return perDiem ? `${fmt(Math.abs(Number(item.amount)||0))}/day` : fmt(Math.abs(Number(item.amount)||0));
}

function renderBudgetItemRow(item, sub, cat, kind){
  const row = document.createElement('div');
  row.className = 'budget-item-row';

  // A compact read-only summary — clicking it opens the Add/Edit line item
  // modal (see openEditDraftItemModal) pre-filled with this item's full
  // details, including a per-month array amount (the modal's "Enter
  // amounts per month" shape), rather than editing fields inline.
  row.classList.add('clickable');
  const summary = document.createElement('div');
  summary.className = 'budget-item-summary';
  const summaryLabelRow = document.createElement('div');
  summaryLabelRow.className = 'budget-item-summary-label-row';
  const summaryLabel = document.createElement('div');
  summaryLabel.className = 'budget-item-summary-label';
  summaryLabel.textContent = item.label || sub.name;
  summaryLabelRow.appendChild(summaryLabel);
  const n = item.linkedDescriptions ? item.linkedDescriptions.length : 0;
  if (!isPerDiemItem(item) && n){
    const linksTag = document.createElement('span');
    linksTag.className = 'budget-item-links-tag';
    linksTag.textContent = `${n} link${n===1?'':'s'}`;
    summaryLabelRow.appendChild(linksTag);
  }
  const summaryMeta = document.createElement('div');
  summaryMeta.className = 'budget-item-summary-meta';
  summaryMeta.textContent = budgetItemFreqText(item);
  summary.appendChild(summaryLabelRow);
  summary.appendChild(summaryMeta);
  summary.addEventListener('click', ()=>openEditDraftItemModal(item, sub, cat, kind));
  row.appendChild(summary);

  // Right-aligned alongside the remove button (not part of the secondary
  // label above) so it stays vertically centered in the row regardless of
  // how tall the label/meta text grows, the same as the remove button.
  const amountEl = document.createElement('div');
  amountEl.className = 'budget-item-amount num';
  amountEl.textContent = budgetItemAmountText(item);
  row.appendChild(amountEl);

  const removeWrap = document.createElement('span');
  removeWrap.className = 'row-delete-wrap';
  const removeBtn = document.createElement('button');
  removeBtn.type = 'button';
  removeBtn.className = 'icon-btn delete-btn';
  removeBtn.title = 'Remove line item';
  removeBtn.innerHTML = DELETE_ICON_SVG;
  removeBtn.addEventListener('click', (e)=>{
    e.stopPropagation();
    sub.items = sub.items.filter(it=>it.id!==item.id);
    renderMid();
    renderRight();
  });
  removeWrap.appendChild(removeBtn);
  row.appendChild(removeWrap);

  return row;
}

// Every distinct actual transaction description on record for a given
// category (income) or category/subcategory (expense), across every
// month/year currently loaded — not just the current month, since a linked
// description should keep matching whatever month later becomes "current"
// as fresh CSVs get loaded. Income has no real per-transaction field
// corresponding to a budget item's own (freely-typed) Subcategory — a
// transaction's "subcategory" is really its source (the budget Category),
// and its description is what would otherwise become its own separate
// leaf row in the ledger (see aggregate()'s income tree) — so linking
// there scopes only by category, offering every description under that
// source regardless of which item's Subcategory the picker was opened
// from.
function distinctDescriptionsFor(kind, category, subcategory){
  const set = new Set();
  DATA.transactions.forEach(t=>{
    if (kind === 'income'){
      if (t.type==='Income' && t.subcategory===category) set.add(t.description);
    } else if (t.type==='Expenses' && t.category===category && t.subcategory===subcategory){
      set.add(t.description);
    }
  });
  return [...set].sort((a,b)=>a.localeCompare(b));
}

// Every OTHER item (in the draft, any category/subcategory) that already
// links a given description, keyed by description — a description can be
// linked to more than one line item at once (e.g. two items modeling the
// same twice-a-month paycheck off one shared description), so this is
// purely informational: the picker (see openLinkTransactionsModal)
// annotates an already-shared description with who else claims it rather
// than hiding it, so sharing one is a visible, deliberate choice. Each
// actual transaction still only ever counts toward ONE of those items'
// matched actual though (first claim wins, in list order — see
// itemMatchedActual/resolveBudgets): shared dollars move between items,
// they don't multiply across them.
function descriptionLinksElsewhere(kind, exceptItemId){
  const list = kind === 'income' ? budgetDraft.income : budgetDraft.expenses;
  const map = new Map();
  list.forEach(c=>c.subcategories.forEach(s=>s.items.forEach(it=>{
    if (it.id === exceptItemId) return;
    (it.linkedDescriptions||[]).forEach(d=>{
      if (!map.has(d)) map.set(d, []);
      map.get(d).push(it.label || s.name);
    });
  })));
  return map;
}

// Modal for choosing which actual transaction descriptions (in this
// item's own category/subcategory) count as this line item's matched
// actual spend — see resolveBudgets. onSaved is called after a successful
// save so the caller can refresh just its own trigger button rather than
// re-rendering the whole editor.
function openLinkTransactionsModal(item, cat, sub, kind, onSaved){
  const available = distinctDescriptionsFor(kind, cat.name, sub.name);
  const linkedElsewhere = descriptionLinksElsewhere(kind, item.id);
  const currentlyLinked = new Set(item.linkedDescriptions || []);

  const scrim = document.createElement('div');
  scrim.className = 'modal-scrim';
  const dialog = document.createElement('div');
  dialog.className = 'modal-dialog';
  dialog.addEventListener('click', e=>e.stopPropagation());
  scrim.appendChild(dialog);

  const title = document.createElement('div');
  title.className = 'modal-title';
  title.textContent = 'Link Transactions';
  dialog.appendChild(title);

  const hint = document.createElement('div');
  hint.className = 'modal-hint';
  // Income scopes by category alone (see distinctDescriptionsFor) — its
  // hint drops the "› Subcategory" segment accordingly, since that field
  // has no real transaction-side counterpart to speak of there.
  hint.textContent = kind === 'income'
    ? `Transactions in ${cat.name} that count toward "${item.label || sub.name}".`
    : `Transactions in ${cat.name} › ${sub.name} that count toward "${item.label || sub.name}".`;
  dialog.appendChild(hint);

  const list = document.createElement('div');
  list.className = 'link-txn-list';
  if (available.length === 0){
    const empty = document.createElement('div');
    empty.className = 'link-txn-empty';
    empty.textContent = kind === 'income'
      ? 'No transactions loaded yet for this category.'
      : 'No transactions loaded yet for this category/subcategory.';
    list.appendChild(empty);
  } else {
    available.forEach(desc=>{
      const option = document.createElement('label');
      option.className = 'link-txn-option';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.value = desc;
      checkbox.checked = currentlyLinked.has(desc);
      const textWrap = document.createElement('div');
      textWrap.className = 'link-txn-text';
      const text = document.createElement('span');
      text.className = 'link-txn-desc';
      text.textContent = desc;
      textWrap.appendChild(text);
      // A description already linked elsewhere isn't excluded — it can be
      // shared across more than one item (see descriptionLinksElsewhere) —
      // just called out here (as a second, muted line) so sharing one is a
      // visible, deliberate choice rather than a surprise later.
      const others = linkedElsewhere.get(desc);
      if (others && others.length){
        const note = document.createElement('span');
        note.className = 'link-txn-shared-note';
        note.textContent = `also linked to ${others.join(', ')}`;
        textWrap.appendChild(note);
      }
      option.appendChild(checkbox);
      option.appendChild(textWrap);
      list.appendChild(option);
    });
  }
  dialog.appendChild(list);

  const actions = document.createElement('div');
  actions.className = 'add-plan-actions';
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'file-btn ghost';
  cancelBtn.textContent = 'Cancel';
  const saveBtn = document.createElement('button');
  saveBtn.type = 'button';
  saveBtn.className = 'file-btn primary';
  saveBtn.textContent = 'Save';
  actions.appendChild(cancelBtn);
  actions.appendChild(saveBtn);
  dialog.appendChild(actions);

  function close(){
    document.removeEventListener('keydown', onKeydown);
    scrim.remove();
  }
  function onKeydown(e){
    if (e.key === 'Escape') close();
  }
  scrim.addEventListener('click', close);
  cancelBtn.addEventListener('click', close);
  saveBtn.addEventListener('click', ()=>{
    item.linkedDescriptions = [...list.querySelectorAll('input:checked')].map(el=>el.value);
    close();
    onSaved();
  });
  document.addEventListener('keydown', onKeydown);

  document.body.appendChild(scrim);
}

// Default right-panel content while editing a budget and nothing is
// selected in the table — overall Income/Expenses/Net draft totals, live-
// updated (via updateBudgetRightSummary) as items change elsewhere.
function renderBudgetSummaryPanel(right){
  const t = draftAnnualTotals(budgetDraft);
  right.innerHTML = `
    <div class="right-header">
      <div class="right-eyebrow">Annual Plan Preview</div>
      <div class="right-title">Budget draft</div>
    </div>
    <div class="right-body">
      <div class="right-total-row"><span class="right-total-label">Income</span><span class="right-total-value num" id="budgetSumIncome">${fmt(t.incomeTotal)}</span></div>
      <div class="right-total-row"><span class="right-total-label">Expenses</span><span class="right-total-value num" id="budgetSumExpenses">${fmt(t.expenseTotal)}</span></div>
      <div class="right-total-row"><span class="right-total-label">Net</span><span class="right-total-value num ${signCls(t.net)}" id="budgetSumNet">${fmtSigned(t.net)}</span></div>
      <div class="right-empty">Select a subcategory to edit its line items. Nothing is saved until you click <b>Apply changes</b>.</div>
    </div>
  `;
  budgetSummaryEls = {
    income: document.getElementById('budgetSumIncome'),
    expenses: document.getElementById('budgetSumExpenses'),
    net: document.getElementById('budgetSumNet'),
  };
}

// Right-panel content while a subcategory is selected in the budget
// editor's table — its annual total plus its editable line items (see
// renderBudgetItemRow), with an add-line-item button at the bottom (same
// "+ Add income"/"+ Add expense" wording as the table's own add rows)
// that opens the shared add-item modal — see openAddDraftItemModal.
function renderBudgetSelectionPanel(right){
  const { kind, catId, subId } = budgetSelection;
  const list = kind === 'income' ? budgetDraft.income : budgetDraft.expenses;
  const cat = list.find(c=>c.id===catId);
  const sub = cat && cat.subcategories.find(s=>s.id===subId);
  if (!cat || !sub){
    budgetSelection = null;
    renderBudgetSummaryPanel(right);
    return;
  }

  const header = document.createElement('div');
  header.className = 'right-header';
  header.innerHTML = `<div class="right-eyebrow">${kind==='income'?'Income':'Spending'}</div><div class="right-title">${escapeHTML(sub.name || '(unnamed subcategory)')}</div>`;
  right.appendChild(header);

  const body = document.createElement('div');
  body.className = 'right-body';
  right.appendChild(body);

  const totalVal = budgetSubYearTotal(sub);
  const totalRow = document.createElement('div');
  totalRow.className = 'right-total-row';
  totalRow.innerHTML = `<span class="right-total-label">${DATA.year} Budget</span><span class="right-total-value num ${signCls(totalVal)}" id="budgetSubTotalEl">${fmtSigned(totalVal)}</span>`;
  body.appendChild(totalRow);
  budgetRightSubTotalEl = totalRow.querySelector('#budgetSubTotalEl');

  const itemsWrap = document.createElement('div');
  itemsWrap.className = 'budget-items';
  sub.items.forEach(item=>{
    itemsWrap.appendChild(renderBudgetItemRow(item, sub, cat, kind));
  });
  body.appendChild(itemsWrap);

  const addItemBtn = document.createElement('button');
  addItemBtn.type = 'button';
  addItemBtn.className = 'add-item-btn';
  addItemBtn.textContent = kind === 'income' ? '+ Add income' : '+ Add expense';
  // Opens the shared add-item modal (see openAddDraftItemModal) rather
  // than dropping a blank, inline-edited row straight into the table.
  addItemBtn.addEventListener('click', openAddDraftItemModal);
  body.appendChild(addItemBtn);
}

/* ============================================================
   RIGHT PANEL
   ============================================================ */
function renderRight(){
  const right = document.getElementById('rightPanelBody');
  right.innerHTML = '';

  // Auto-expand whenever the selected subcategory changes to a new one
  // (a fresh key here), not on every render while the same one stays
  // selected — so a manual collapse sticks until the user picks a
  // *different* subcategory, but picking any new one always reveals it.
  const selectionKey = budgetEditMode
    ? (budgetSelection ? `budget:${budgetSelection.kind}:${budgetSelection.catId}:${budgetSelection.subId}` : null)
    : (timeframe !== 'transactions' && selectedSub ? `sub:${selectedSub.kind}:${selectedSub.category}:${selectedSub.subcategory}` : null);
  if (selectionKey && selectionKey !== rightPanelLastSelectionKey) setRightPanelCollapsed(false);
  rightPanelLastSelectionKey = selectionKey;

  // .right-header's height varies (a long subcategory name can wrap to a
  // second line), unlike the mid panel's fixed-height .mid-title, so any
  // sticky table thead underneath it (table.txn-list, see styles.css)
  // can't just use a constant offset — measure the header actually
  // rendered below and publish it as a CSS var for that thead's `top`.
  // .right itself stays a constant width whether collapsed or not (see
  // .right in styles.css), so unlike the collapse animation itself, this
  // measurement is never thrown off by an in-between width — scheduling
  // it for next frame (after every branch below has finished mutating
  // `right`, regardless of which one ran) is enough.
  requestAnimationFrame(()=>{
    const headerEl = right.querySelector('.right-header');
    right.style.setProperty('--right-sticky-top', (headerEl ? headerEl.getBoundingClientRect().height : 0) + 'px');
  });

  if (budgetEditMode){
    budgetRightSubTotalEl = null;
    if (budgetSelection) renderBudgetSelectionPanel(right);
    else renderBudgetSummaryPanel(right);
    return;
  }

  if (timeframe === 'transactions'){
    right.innerHTML = `<div class="right-body"><div class="right-empty">Browse and filter every transaction in the main panel.</div></div>`;
    return;
  }
  if (timeframe === 'charts'){
    right.innerHTML = `<div class="right-body"><div class="right-empty">Charts track your budgeted and actual net over the year in the main panel.</div></div>`;
    return;
  }
  if (!selectedSub){
    right.innerHTML = `<div class="right-body"><div class="right-empty">Select a subcategory to see its ${timeframe==='year' ? (pill==='plan'?'planned line items':'transactions') : 'transactions'} here.</div></div>`;
    return;
  }

  const subName = selectedSub.subcategory;
  const headerEl = document.createElement('div');
  headerEl.className = 'right-header';
  const eyebrowEl = document.createElement('div');
  const titleEl = document.createElement('div');
  titleEl.className = 'right-title';
  titleEl.textContent = subName;
  headerEl.appendChild(eyebrowEl);
  headerEl.appendChild(titleEl);
  right.appendChild(headerEl);

  const body = document.createElement('div');
  body.className = 'right-body';
  right.appendChild(body);

  if (timeframe !== 'year'){
    eyebrowEl.className = 'right-eyebrow';
    eyebrowEl.textContent = `${monthFullName(timeframe)} Transactions`;
    // The month actually in progress also gets whatever's left of its
    // budgeted/forecasted amounts below its real transactions (same
    // actual-then-remaining list, and the same muted "planned" styling for
    // the remaining rows, as the Year table's Forecast pill — see
    // currentMonthProjectedRows) — a past or future month has no such
    // "remaining" concept, so it's still a plain actual list.
    if (timeframe === DATA.currentMonthIndex){
      renderRightTxnTable(body, currentMonthProjectedRows(timeframe));
    } else {
      renderRightActualList(body, timeframe);
    }
    return;
  }

  eyebrowEl.className = 'right-eyebrow';
  eyebrowEl.textContent = pill==='plan' ? 'Planned Transactions' : (pill==='projection' ? 'Projected Transactions' : 'YTD Transactions');

  if (pill === 'ytd'){
    renderRightActualList(body, null);
  } else if (pill === 'plan'){
    renderRightPlannedList(body, null, null);
  } else {
    renderRightProjectedList(body);
  }
}

function getSelectedBudgetItems(){
  const group = selectedSub.kind === 'expense' ? BUDGETS.expenses : BUDGETS.income;
  const sub = (group[selectedSub.category]||{})[selectedSub.subcategory];
  return sub ? sub.items : [];
}

// Normalizes the modal's raw amount field into what actually gets stored:
// a single signed number for the ordinary case, or a signed 12-value array
// when rawAmount is itself an array (the "Enter amounts per month" shape —
// see openAddBudgetItemModal). Returns null when there's nothing usable to
// save: the ordinary case needs a positive amount, the array case needs at
// least one non-zero month (an all-zero item would be pointless either way).
function resolveDraftItemAmount(rawAmount, kind){
  const sign = v => kind === 'expense' ? -Math.abs(v) : Math.abs(v);
  if (Array.isArray(rawAmount)){
    const amounts = rawAmount.map(v=>Number(v) || 0);
    if (!amounts.some(v=>v !== 0)) return null;
    return amounts.map(sign);
  }
  const amt = Math.abs(Number(rawAmount) || 0);
  return amt === 0 ? null : sign(amt);
}

// Adds a new raw budget line item for whatever's selected in the budget
// editor — target is {kind,category,subcategory}, with the same
// category/subcategory-name-based find-or-create behavior the modal's own
// free-text Category/Subcategory fields rely on (see openAddBudgetItemModal).
// Writes into budgetDraft rather than straight into BUDGETS_RAW, since
// nothing in the editor is real until Save. Selects the (possibly
// newly-created) subcategory afterward, same as clicking it directly, so
// the added item is right there in the right panel.
function addDraftBudgetItem(target, freq, label, rawAmount, amountType, linkedDescriptions, dayOfMonth){
  const amount = resolveDraftItemAmount(rawAmount, target.kind);
  if (amount === null) return false;
  const isVarying = Array.isArray(amount);
  const list = target.kind === 'income' ? budgetDraft.income : budgetDraft.expenses;
  let cat = list.find(c=>c.name === target.category);
  if (!cat){
    cat = { id: nextBudgetId(), name: target.category, subcategories: [] };
    list.push(cat);
  }
  let sub = cat.subcategories.find(s=>s.name === target.subcategory);
  if (!sub){
    sub = { id: nextBudgetId(), name: target.subcategory, items: [] };
    cat.subcategories.push(sub);
  }
  // An explicit per-month array has no meaningful "every month" vs.
  // "specific months" distinction (each month's own value already says
  // whether it applies), and no per diem rate either — see
  // resolveLineItem's array branch, which only fires for freq "monthly".
  const resolvedAmountType = (!isVarying && amountType === 'perDiem') ? 'perDiem' : 'monthly';
  sub.items.push({
    id: nextBudgetId(),
    freq: isVarying ? 'monthly' : freq,
    amountType: resolvedAmountType,
    linkedDescriptions: (resolvedAmountType!=='perDiem' && linkedDescriptions) ? [...linkedDescriptions] : [],
    label: (label && label.trim()) || target.subcategory,
    amount,
    dayOfMonth: resolvedAmountType!=='perDiem' ? dayOfMonth : undefined,
  });
  budgetOpenCats.add(cat.id);
  budgetSelection = { kind: target.kind, catId: cat.id, subId: sub.id };
  return true;
}

// Applies an edit (from the same modal, in edit mode — see
// openAddBudgetItemModal/openEditDraftItemModal) to an existing draft item:
// relocates it to the target category/subcategory (creating either as
// needed, same find-or-create as addDraftBudgetItem above) — which may be a
// different Income/Spending list than it started in, since the modal's Type
// toggle stays editable — and overwrites its fields in place. The item's id
// (and thus its identity for descriptionLinksElsewhere) stays stable across
// the move, since this relocates the actual item object rather than
// creating a new one.
function updateDraftBudgetItem(item, target, freq, label, rawAmount, amountType, linkedDescriptions, dayOfMonth){
  const amount = resolveDraftItemAmount(rawAmount, target.kind);
  if (amount === null) return false;
  const isVarying = Array.isArray(amount);
  [budgetDraft.income, budgetDraft.expenses].forEach(list=>{
    list.forEach(c=>c.subcategories.forEach(s=>{
      const idx = s.items.indexOf(item);
      if (idx !== -1) s.items.splice(idx, 1);
    }));
  });
  const list = target.kind === 'income' ? budgetDraft.income : budgetDraft.expenses;
  let cat = list.find(c=>c.name === target.category);
  if (!cat){
    cat = { id: nextBudgetId(), name: target.category, subcategories: [] };
    list.push(cat);
  }
  let sub = cat.subcategories.find(s=>s.name === target.subcategory);
  if (!sub){
    sub = { id: nextBudgetId(), name: target.subcategory, items: [] };
    cat.subcategories.push(sub);
  }
  const resolvedAmountType = (!isVarying && amountType === 'perDiem') ? 'perDiem' : 'monthly';
  item.freq = isVarying ? 'monthly' : freq;
  item.amountType = resolvedAmountType;
  item.label = (label && label.trim()) || target.subcategory;
  item.amount = amount;
  item.linkedDescriptions = (resolvedAmountType!=='perDiem' && linkedDescriptions) ? [...linkedDescriptions] : [];
  item.dayOfMonth = resolvedAmountType!=='perDiem' ? dayOfMonth : undefined;
  sub.items.push(item);
  budgetOpenCats.add(cat.id);
  budgetSelection = { kind: target.kind, catId: cat.id, subId: sub.id };
  return true;
}

// Category/subcategory options for the add-item modal's Type-dependent
// dropdowns while in the budget editor — the in-progress draft, merged
// with whatever categories/subcategories loaded transactions already
// establish (DATA.categories/DATA.incomeSubcats), same idea as
// mergedExpenseCategories/mergedIncomeSubcats (the read-only flow's
// equivalent, which merges the same transaction data with the committed
// BUDGETS instead of the draft) — so a category a transactions CSV
// already uses shows up here even before it's been added to this budget.
// The modal only reads `.name` off each entry, so both sources' shapes
// map down to the same plain {name, subcategories:[{name}]} regardless
// of what other fields they carry.
function draftCategoriesFor(kind){
  const txCats = kind === 'income' ? DATA.incomeSubcats : DATA.categories;
  const draftList = kind === 'income' ? budgetDraft.income : budgetDraft.expenses;
  const result = txCats.map(c=>({ name: c.name, subcategories: c.subcategories.map(s=>({ name: s.name })) }));
  const byName = new Map(result.map(c=>[c.name, c]));
  draftList.forEach(cat=>{
    let entry = byName.get(cat.name);
    if (!entry){
      entry = { name: cat.name, subcategories: [] };
      byName.set(cat.name, entry);
      result.push(entry);
    }
    const subByName = new Map(entry.subcategories.map(s=>[s.name, s]));
    cat.subcategories.forEach(sub=>{
      if (!subByName.has(sub.name)){
        const subEntry = { name: sub.name };
        entry.subcategories.push(subEntry);
        subByName.set(sub.name, subEntry);
      }
    });
  });
  return result;
}

function getSelectedTxns(monthFilter){
  // An income subcategory row backed by a linked item (see
  // incomeLinkedSlots/mergedIncomeSubcats) has no real transaction field
  // matching its own (freely-typed) Subcategory name directly — its actual
  // transactions are whichever descriptions that item(s) actually link, so
  // drilling into that row falls back to matching on those instead of an
  // exact description match.
  const incomeLinkedDescs = selectedSub.kind === 'income'
    ? incomeLinkedSlots().bySlot.get(selectedSub.category+'||'+selectedSub.subcategory)
    : null;
  return DATA.transactions.filter(t=>{
    if (selectedSub.kind==='expense'){
      if (t.type!=='Expenses' || t.category!==selectedSub.category || t.subcategory!==selectedSub.subcategory) return false;
    } else {
      if (t.type!=='Income' || t.subcategory!==selectedSub.category) return false;
      const matches = incomeLinkedDescs ? incomeLinkedDescs.has(t.description) : t.description===selectedSub.subcategory;
      if (!matches) return false;
    }
    if (monthFilter!==null && monthFilter!==undefined && t.month!==monthFilter) return false;
    return true;
  }).sort((a,b)=> a.date < b.date ? -1 : (a.date>b.date?1:0));
}

function renderRightTxnTable(container, rows){
  const total = rows.reduce((a,r)=>a+r.amount,0);
  const totalRow = document.createElement('div');
  totalRow.className = 'right-total-row';
  totalRow.innerHTML = `<span class="right-total-label">Total</span><span class="right-total-value num ${signCls(total)}">${fmt(total)}</span>`;
  container.appendChild(totalRow);

  const table = document.createElement('table');
  table.className = 'txn-list';
  table.innerHTML = `<thead><tr><th>Date</th><th>Description</th><th>Amount</th></tr></thead>`;
  const tbody = document.createElement('tbody');
  if (rows.length===0){
    tbody.innerHTML = `<tr><td colspan="3" style="color:var(--text-muted);padding:14px 0;">No transactions.</td></tr>`;
  } else {
    rows.forEach(r=>{
      const tr = document.createElement('tr');
      tr.className = r.planned ? 'planned' : '';
      tr.innerHTML = `<td class="txn-date">${r.dateLabel}</td><td>${escapeHTML(r.description)}</td><td class="amt ${r.planned?'':signCls(r.amount)}">${fmt(r.amount)}</td>`;
      tbody.appendChild(tr);
    });
  }
  table.appendChild(tbody);
  // Not wrapScroll()-wrapped like the mid panel's wide ledger tables — its
  // fixed Date/Description/Amount columns always fit the 360px right
  // panel, so it never needs its own horizontal scroll, and skipping the
  // wrapper means its sticky thead (see table.txn-list th in styles.css)
  // binds correctly to .right (the panel that actually scrolls) instead
  // of being stranded inside a redundant nested scroll container.
  container.appendChild(table);
}

// "date" column text for a real transaction row (see renderRightActualList,
// currentMonthProjectedRows, renderRightProjectedList below) — "Jan 4"
// rather than a bare "1/4", matching the "Mon D" shape budgetedDateLabel
// below already uses for a planned/forecasted row in the same column.
function txnDateLabel(t){
  const mi = parseInt(t.date.slice(5,7),10) - 1;
  const day = parseInt(t.date.slice(8,10),10);
  return `${MONTHS[mi]} ${day}`;
}
// Transactions table's own "Date" column (see renderTransactionsBody) —
// "yyyy Mon d" (e.g. "2026 Feb 7") rather than the bare ISO string the
// row's own `date` field holds. Carries the year, unlike txnDateLabel
// above — that one's only ever used in the right panel's *current*-month
// lists, where the year is already implied, but this table can span
// multiple years' worth of transactions at once.
function txnTableDateLabel(dateStr){
  const year = dateStr.slice(0,4);
  const mi = parseInt(dateStr.slice(5,7),10) - 1;
  const day = parseInt(dateStr.slice(8,10),10);
  return `${year} ${MONTHS[mi]} ${day}`;
}
function renderRightActualList(container, monthFilter){
  const txns = getSelectedTxns(monthFilter).map(t=>({
    dateLabel: txnDateLabel(t),
    description: t.description,
    amount: t.amount,
    planned: false,
  }));
  renderRightTxnTable(container, txns);
}

// Compact "date" column text for a budgeted/forecasted row (see
// renderRightPlannedList, currentMonthProjectedRows, renderRightProjectedList
// below) — the plain month abbreviation, or that item's own Day of the
// month appended when it has one set ("Mar 5"), echoing the M/D shorthand
// a real transaction row already uses in the same column. Clamped to the
// month's actual last day (e.g. a dayOfMonth of 31 lands on "Nov 30"), same
// as addMonthlyItemDaily's own placement of this item on the chart.
function budgetedDateLabel(m, item){
  if (!item.dayOfMonth) return MONTHS[m];
  const day = Math.min(Number(item.dayOfMonth), daysInMonth(DATA.year, m));
  return `${MONTHS[m]} ${day}`;
}
// A single month's worth of planned/remaining rows (see
// renderRightPlannedList, currentMonthProjectedRows,
// renderRightProjectedList) get pushed in whatever order their source
// items happen to iterate in (linked/unlinked/per-diem passes, or just
// items.forEach) — not day-of-month order — so every caller sorts its own
// month's chunk through here before appending it to the panel's full row
// list. An item with no Day of the month set (per diem items included)
// sorts after every dated item, in its original relative order (Array#sort
// is stable).
function sortRowsByDay(rows){
  return rows.slice().sort((a,b)=>(a._day ?? Infinity) - (b._day ?? Infinity));
}
function renderRightPlannedList(container, monthFilter){
  const items = getSelectedBudgetItems();
  const rows = [];
  for (let m=0;m<12;m++){
    if (monthFilter!==null && monthFilter!==undefined && m!==monthFilter) continue;
    const monthRows = [];
    items.forEach(it=>{
      const v = it.monthly[m];
      if (v){
        monthRows.push({ dateLabel: budgetedDateLabel(m, it), description: it.label, amount: v, _m:m, planned: true, _day: it.dayOfMonth ? Number(it.dayOfMonth) : Infinity });
      }
    });
    rows.push(...sortRowsByDay(monthRows));
  }
  renderRightTxnTable(container, rows);
}

// Centered modal (with a scrim behind it) for the budget editor's unified
// add/edit line item form — built fresh and appended to <body> each time it
// opens, so it overlays the whole app rather than being scoped to the right
// panel. Opened via openAddDraftItemModal() (the "+ Add income"/"+ Add
// expense" row) or openEditDraftItemModal() (clicking an existing item's
// summary row) — both write into budgetDraft rather than straight into
// BUDGETS_RAW, since nothing here is real until Save (see
// addDraftBudgetItem/updateDraftBudgetItem).
// `opts`: { kind, category, subcategory } is the initial selection (all
// changeable in the form itself); `getCategories(kind)` returns the
// category/subcategory option list for a given Type. The Months picker's
// selection always resolves (see freqArgFromSelection) to exactly one freq
// value — "monthly", a single month code, or an array of 2-11 month codes
// (see freqMonthCodes) — so exactly one item is written either way: in add
// mode via `onAdd(target, freq, label, amount, amountType,
// linkedDescriptions, dayOfMonth)`, or in edit mode (`opts.editItem` set to
// the raw item being edited) via `onSave(item, target, freq, label, amount,
// amountType, linkedDescriptions, dayOfMonth)` instead, which
// relocates/updates it.
function openAddBudgetItemModal(opts){
  const isEdit = !!opts.editItem;
  let currentKind = opts.kind;
  // Amount type — whether Amount below is a flat total for whichever
  // month(s) get picked, or a per-day rate multiplied out by the number of
  // days in each of those months (see resolveLineItem and, for the
  // Forecast pill's current-month figure specifically,
  // itemCurrentMonthSplit). Declared up top since the Description field's
  // link badge (built before the Amount field) already needs to read it.
  let amountType = isEdit && opts.editItem.amountType === 'perDiem' ? 'perDiem' : 'monthly';
  // Working copy of linkedDescriptions, only committed to the real item on
  // Save — see the Link Transactions modal wiring below.
  let pendingLinkedDescriptions = isEdit ? [...(opts.editItem.linkedDescriptions || [])] : [];
  const categoriesFor = (k) => opts.getCategories(k);

  const scrim = document.createElement('div');
  scrim.className = 'modal-scrim';

  const dialog = document.createElement('div');
  dialog.className = 'modal-dialog';
  dialog.addEventListener('click', e=>e.stopPropagation());
  scrim.appendChild(dialog);

  const title = document.createElement('div');
  title.className = 'modal-title';
  title.textContent = isEdit ? 'Edit line item' : 'Add line item';
  dialog.appendChild(title);

  // Type — Income vs. Spending, at the top since it decides which
  // category/subcategory options the fields below offer. No field label —
  // the two pills read as self-explanatory on their own.
  const typeRow = document.createElement('div');
  typeRow.className = 'modal-type-pills';
  dialog.appendChild(typeRow);

  const incomeTypePill = document.createElement('button');
  incomeTypePill.type = 'button';
  incomeTypePill.className = 'pill';
  incomeTypePill.textContent = 'Income';
  const expenseTypePill = document.createElement('button');
  expenseTypePill.type = 'button';
  expenseTypePill.className = 'pill';
  expenseTypePill.textContent = 'Spending';
  typeRow.appendChild(incomeTypePill);
  typeRow.appendChild(expenseTypePill);
  const syncTypePills = () => {
    incomeTypePill.classList.toggle('active', currentKind==='income');
    expenseTypePill.classList.toggle('active', currentKind==='expense');
  };
  syncTypePills();

  // Category / subcategory — plain free-text fields (with a typeahead of
  // existing names, see bindTypeahead) rather than a <select> + "+ New"
  // affordance: typing an unrecognized name simply creates it on Save,
  // exactly like addDraftBudgetItem/updateDraftBudgetItem's own
  // find-or-create-by-name behavior, so there's nothing extra to wire up
  // here for the "new category" case.
  const catSubGroup = document.createElement('div');
  catSubGroup.className = 'modal-group';
  dialog.appendChild(catSubGroup);

  const catField = document.createElement('div');
  catField.className = 'modal-field';
  const catLabel = document.createElement('div');
  catLabel.className = 'modal-field-label';
  catLabel.textContent = 'Category';
  const catInput = document.createElement('input');
  catInput.type = 'text';
  catInput.className = 'modal-pill-input';
  catInput.placeholder = 'Category';
  catInput.value = opts.category || '';
  catField.appendChild(catLabel);
  catField.appendChild(catInput);
  catSubGroup.appendChild(catField);

  const subField = document.createElement('div');
  subField.className = 'modal-field';
  const subLabel = document.createElement('div');
  subLabel.className = 'modal-field-label';
  subLabel.textContent = 'Subcategory';
  const subInput = document.createElement('input');
  subInput.type = 'text';
  subInput.className = 'modal-pill-input';
  subInput.placeholder = 'Subcategory';
  subInput.value = opts.subcategory || '';
  subField.appendChild(subLabel);
  subField.appendChild(subInput);
  catSubGroup.appendChild(subField);

  const catSuggestions = () => categoriesFor(currentKind).map(c=>c.name);
  const subSuggestions = () => {
    const catName = catInput.value.trim().toLowerCase();
    const cat = categoriesFor(currentKind).find(c=>c.name.toLowerCase()===catName);
    return cat ? cat.subcategories.map(s=>s.name) : [];
  };
  bindTypeahead(catInput, catSuggestions);
  bindTypeahead(subInput, subSuggestions);
  catInput.addEventListener('typeahead-pick', (e)=>{ catInput.value = e.detail; updateSaveEnabled(); });
  subInput.addEventListener('typeahead-pick', (e)=>{ subInput.value = e.detail; updateSaveEnabled(); });

  function selectType(kind){
    if (kind === currentKind) return;
    currentKind = kind;
    syncTypePills();
    // Income and Spending are disjoint category namespaces, so there's no
    // "same" category/subcategory to carry over across the switch.
    catInput.value = '';
    subInput.value = '';
    syncLinkBadgeVisibility();
    updateSaveEnabled();
  }
  incomeTypePill.addEventListener('click', ()=>selectType('income'));
  expenseTypePill.addEventListener('click', ()=>selectType('expense'));

  const descAmountGroup = document.createElement('div');
  descAmountGroup.className = 'modal-group';
  dialog.appendChild(descAmountGroup);

  // Description — this item's own label. Doubles as the trigger for the
  // "link specific transactions" picker (see openLinkTransactionsModal): an
  // inline badge inside the same pill, reading "add links" until something
  // is linked, then "N transaction link(s)" in an accent color. Only
  // meaningful for a flat (non-per-diem) expense item — see
  // renderBudgetItemRow's identical condition for the equivalent old inline
  // Link button.
  const labelField = document.createElement('div');
  labelField.className = 'modal-field';
  const labelFieldLabel = document.createElement('div');
  labelFieldLabel.className = 'modal-field-label';
  labelFieldLabel.textContent = 'Description';
  const labelWrap = document.createElement('div');
  labelWrap.className = 'modal-input-wrap';
  const labelInput = document.createElement('input');
  labelInput.type = 'text';
  labelInput.className = 'modal-pill-input';
  labelInput.placeholder = 'Description';
  labelInput.value = isEdit ? (opts.editItem.label || '') : '';
  const linkBadge = document.createElement('button');
  linkBadge.type = 'button';
  linkBadge.className = 'modal-link-badge';
  labelWrap.appendChild(labelInput);
  labelWrap.appendChild(linkBadge);
  labelField.appendChild(labelFieldLabel);
  labelField.appendChild(labelWrap);
  descAmountGroup.appendChild(labelField);

  function syncLinkBadge(){
    const n = pendingLinkedDescriptions.length;
    linkBadge.textContent = n ? `${n} transaction link${n===1?'':'s'}` : 'add links';
    linkBadge.classList.toggle('linked', n > 0);
  }
  function syncLinkBadgeVisibility(){
    // Available for both Income and Spending — only per-diem items have no
    // single "planned" figure a matched transaction could compare against
    // (see itemMatchedActual/resolveBudgets).
    const show = amountType !== 'perDiem';
    linkBadge.hidden = !show;
    labelWrap.classList.toggle('has-badge', show);
  }
  syncLinkBadge();
  syncLinkBadgeVisibility();
  linkBadge.addEventListener('click', ()=>{
    const pseudoCat = { name: catInput.value.trim() };
    const pseudoSub = { name: subInput.value.trim() };
    const pseudoItem = { id: isEdit ? opts.editItem.id : '__pending__', label: labelInput.value, linkedDescriptions: pendingLinkedDescriptions };
    openLinkTransactionsModal(pseudoItem, pseudoCat, pseudoSub, currentKind, ()=>{
      pendingLinkedDescriptions = pseudoItem.linkedDescriptions;
      syncLinkBadge();
    });
  });

  // Whether the Amount field is in its ordinary single-value shape, or its
  // "different amount every month" shape (a bill like natural gas or
  // electric that's monthly but never the same total twice) — see
  // resolveLineItem's explicit-12-value-array branch, which this produces.
  // Starts on for an existing item that already has an array amount (see
  // budgetsRawToDraft/the legacy inline editor this modal now supersedes
  // for that case).
  let varyByMonth = isEdit && Array.isArray(opts.editItem.amount);

  const amountField = document.createElement('div');
  amountField.className = 'modal-field';
  const amountLabelRow = document.createElement('div');
  amountLabelRow.className = 'modal-field-label-row';
  const amountFieldLabel = document.createElement('div');
  amountFieldLabel.className = 'modal-field-label';
  amountFieldLabel.textContent = 'Amount';
  const varyToggleBtn = document.createElement('button');
  varyToggleBtn.type = 'button';
  varyToggleBtn.className = 'modal-field-toggle';
  amountLabelRow.appendChild(amountFieldLabel);
  amountLabelRow.appendChild(varyToggleBtn);
  amountField.appendChild(amountLabelRow);

  const amountWrap = document.createElement('div');
  amountWrap.className = 'modal-input-wrap has-toggle';
  const amountInput = document.createElement('input');
  amountInput.type = 'number';
  amountInput.step = '1';
  amountInput.className = 'modal-pill-input num';
  amountInput.placeholder = '0';
  amountInput.value = (isEdit && !varyByMonth) ? (Math.abs(Number(opts.editItem.amount)||0) || '') : '';
  const amountTypeToggle = document.createElement('div');
  amountTypeToggle.className = 'modal-amount-type-toggle';
  amountWrap.appendChild(amountInput);
  amountWrap.appendChild(amountTypeToggle);
  amountField.appendChild(amountWrap);

  // One small amount input per month, shown instead of amountWrap while
  // varyByMonth is on. A month left at 0 simply contributes nothing that
  // month (see the hint below) rather than needing its own on/off control.
  const monthAmountsGrid = document.createElement('div');
  monthAmountsGrid.className = 'month-amounts-grid';
  const monthAmountInputs = MONTHS.map((m, i)=>{
    const cell = document.createElement('label');
    cell.className = 'month-amount-cell';
    const cellLabel = document.createElement('span');
    cellLabel.className = 'month-amount-label';
    cellLabel.textContent = m;
    const cellInput = document.createElement('input');
    cellInput.type = 'number';
    cellInput.step = '1';
    cellInput.className = 'modal-pill-input num month-amount-input';
    cellInput.placeholder = '0';
    const existing = varyByMonth ? Math.abs(Number(opts.editItem.amount[i]) || 0) : 0;
    cellInput.value = existing || '';
    cell.appendChild(cellLabel);
    cell.appendChild(cellInput);
    monthAmountsGrid.appendChild(cell);
    return cellInput;
  });
  amountField.appendChild(monthAmountsGrid);

  descAmountGroup.appendChild(amountField);

  const perMonthPill = document.createElement('button');
  perMonthPill.type = 'button';
  perMonthPill.className = 'pill pill-compact';
  perMonthPill.textContent = 'per month';
  const perDiemPill = document.createElement('button');
  perDiemPill.type = 'button';
  perDiemPill.className = 'pill pill-compact';
  perDiemPill.textContent = 'per diem';
  amountTypeToggle.appendChild(perMonthPill);
  amountTypeToggle.appendChild(perDiemPill);
  const syncAmountTypePills = () => {
    perMonthPill.classList.toggle('active', amountType === 'monthly');
    perDiemPill.classList.toggle('active', amountType === 'perDiem');
  };
  syncAmountTypePills();
  perMonthPill.addEventListener('click', ()=>{
    amountType = 'monthly';
    syncAmountTypePills();
    syncLinkBadgeVisibility();
    syncDayFieldVisibility();
  });
  perDiemPill.addEventListener('click', ()=>{
    amountType = 'perDiem';
    // A per-diem item has no single "planned" figure to compare a matched
    // transaction against (see resolveBudgets), so any existing links stop
    // applying — same reset addDraftBudgetItem/updateDraftBudgetItem does
    // at save-time if this slips through some other way.
    pendingLinkedDescriptions = [];
    syncLinkBadge();
    syncAmountTypePills();
    syncLinkBadgeVisibility();
    syncDayFieldVisibility();
  });

  // Months picker — a pill toggle group (same look as the Expenses/Income
  // and YTD/Projection/Plan pills elsewhere) instead of a <select>. "All"
  // and specific months are mutually exclusive, but any number of specific
  // months can stay selected together — see freqArgFromSelection below for
  // how that set of selections becomes the one saved item's freq: a single
  // month keeps the original one-time-item shape, and 2-11 months become
  // one item spanning that whole set (see freqMonthCodes) rather than one
  // separate item per month.
  const selectedFreqs = new Set(isEdit ? (freqMonthCodes(opts.editItem.freq) || ['monthly']) : ['monthly']);
  const freqPillEls = {};
  const syncFreqPills = () => {
    Object.entries(freqPillEls).forEach(([val,el])=>el.classList.toggle('active', selectedFreqs.has(val)));
  };

  const freqField = document.createElement('div');
  freqField.className = 'modal-field';
  const freqLabel = document.createElement('div');
  freqLabel.className = 'modal-field-label';
  freqLabel.textContent = 'Months';
  freqField.appendChild(freqLabel);
  dialog.appendChild(freqField);

  const freqSection = document.createElement('div');
  freqSection.className = 'freq-section';
  freqField.appendChild(freqSection);

  const allPill = document.createElement('button');
  allPill.type = 'button';
  allPill.className = 'pill freq-pill freq-pill-all';
  allPill.textContent = 'All';
  allPill.addEventListener('click', ()=>{
    selectedFreqs.clear();
    selectedFreqs.add('monthly');
    syncFreqPills();
    updateSaveEnabled();
  });
  freqPillEls.monthly = allPill;
  freqSection.appendChild(allPill);

  const monthsGrid = document.createElement('div');
  monthsGrid.className = 'freq-months-grid';
  MONTHS.forEach((m,i)=>{
    const val = MONTH_ABBR[i];
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pill freq-pill freq-pill-month';
    b.textContent = m[0];
    b.title = MONTHS_FULL[i];
    b.addEventListener('click', ()=>{
      selectedFreqs.delete('monthly');
      if (selectedFreqs.has(val)) selectedFreqs.delete(val); else selectedFreqs.add(val);
      syncFreqPills();
      updateSaveEnabled();
    });
    freqPillEls[val] = b;
    monthsGrid.appendChild(b);
  });
  freqSection.appendChild(monthsGrid);
  syncFreqPills();

  // Resolves the Months picker's current selection down to the single freq
  // value the saved item actually gets (see freqMonthCodes): "monthly" for
  // "All" (or, equivalently, every individual month picked by hand), a
  // single month code for exactly one, or an array of codes — sorted into
  // calendar order regardless of click order — for 2-11 of them together.
  function freqArgFromSelection(){
    const freqs = [...selectedFreqs];
    if (freqs.length === 1) return freqs[0];
    if (freqs.length === 12) return 'monthly';
    return freqs.sort((a,b)=>MONTH_ABBR.indexOf(a)-MONTH_ABBR.indexOf(b));
  }

  // Day of the month — optional, estimates which calendar day this item's
  // flat amount is expected to actually post on (a mortgage due the 1st, a
  // subscription that renews the 15th), feeding the Year Net Cash Flow
  // chart's day-exact Budgeted line (see dailyBudgetPoints) instead of that
  // line just spreading the month's total evenly across every day of the
  // month, which is what still happens here whenever this is left blank.
  // Only meaningful for a flat (non-per-diem) amount — a per-diem rate
  // already applies to every day of the month on its own — but shown in
  // both the single-amount and "Enter amounts per month" shapes, since
  // either one can still have a real due date. Not every month has a 29th,
  // 30th, or 31st, so those three values fall back to that month's actual
  // last day wherever it's short (see dailyBudgetPoints) — the note beside
  // the input spells that out whenever one of them is entered.
  const dayField = document.createElement('div');
  dayField.className = 'modal-field';
  const dayLabel = document.createElement('div');
  dayLabel.className = 'modal-field-label';
  dayLabel.textContent = 'Day of the month';
  dayField.appendChild(dayLabel);
  const dayRow = document.createElement('div');
  dayRow.className = 'modal-day-row';
  const dayInputWrap = document.createElement('div');
  dayInputWrap.className = 'day-of-month-field';
  const dayInput = document.createElement('input');
  dayInput.type = 'text';
  dayInput.inputMode = 'numeric';
  dayInput.className = 'modal-pill-input num';
  dayInput.placeholder = 'Optional';
  dayInput.value = (isEdit && opts.editItem.dayOfMonth) ? String(opts.editItem.dayOfMonth) : '';
  dayInputWrap.appendChild(dayInput);
  const dayNote = document.createElement('div');
  dayNote.className = 'modal-field-note';
  dayNote.textContent = 'or last day of the month';
  dayRow.appendChild(dayInputWrap);
  dayRow.appendChild(dayNote);
  dayField.appendChild(dayRow);
  dialog.appendChild(dayField);

  function syncDayNote(){
    const n = Number(dayInput.value);
    dayNote.hidden = !(n >= 29 && n <= 31);
  }
  dayInput.addEventListener('input', ()=>{
    let digits = dayInput.value.replace(/\D/g,'').slice(0,2);
    if (digits) digits = String(Math.min(31, parseInt(digits,10)));
    dayInput.value = digits;
    syncDayNote();
  });
  syncDayNote();

  // Hidden alongside the per-diem amount type, same as the link badge (see
  // syncLinkBadgeVisibility) — a per-diem rate has no single day to post on.
  function syncDayFieldVisibility(){
    dayField.hidden = amountType === 'perDiem';
  }
  syncDayFieldVisibility();

  const actions = document.createElement('div');
  actions.className = 'add-plan-actions';
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'file-btn ghost';
  cancelBtn.textContent = 'Cancel';
  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.className = 'file-btn primary';
  addBtn.textContent = 'Save';
  actions.appendChild(cancelBtn);
  actions.appendChild(addBtn);
  dialog.appendChild(actions);

  // Save stays disabled until every required field has something in it —
  // matches the mockup's greyed-out Save in the empty state. In the
  // per-month shape, that just means at least one month is non-zero (an
  // all-zero item would be pointless — same "must be > 0" bar as the
  // ordinary single-amount case, just satisfied by any one of the 12).
  function updateSaveEnabled(){
    const amountOk = varyByMonth
      ? monthAmountInputs.some(inp=>Number(inp.value) > 0)
      : Number(amountInput.value) > 0;
    const ok = catInput.value.trim() && subInput.value.trim() && labelInput.value.trim()
      && amountOk && selectedFreqs.size > 0;
    addBtn.disabled = !ok;
  }
  catInput.addEventListener('input', updateSaveEnabled);
  subInput.addEventListener('input', updateSaveEnabled);
  labelInput.addEventListener('input', updateSaveEnabled);
  amountInput.addEventListener('input', updateSaveEnabled);
  monthAmountInputs.forEach(inp=>inp.addEventListener('input', updateSaveEnabled));

  // Toggling on forces the Months picker to "All" and hides it — a
  // per-month amount already encodes "doesn't apply this month" as a plain
  // 0, so a separate freq selection would just be redundant. Also drops
  // back to the ordinary "monthly" amountType, since per-diem's per-day
  // rate has no meaning alongside 12 explicit month totals.
  function syncVaryToggle(){
    varyToggleBtn.textContent = varyByMonth ? 'Use one amount' : 'Enter amounts per month';
    amountFieldLabel.textContent = varyByMonth ? 'Amounts per month' : 'Amount';
    amountWrap.hidden = varyByMonth;
    monthAmountsGrid.hidden = !varyByMonth;
    freqField.hidden = varyByMonth;
    if (varyByMonth){
      selectedFreqs.clear();
      selectedFreqs.add('monthly');
      syncFreqPills();
      if (amountType === 'perDiem'){
        amountType = 'monthly';
        syncAmountTypePills();
      }
      syncLinkBadgeVisibility();
      syncDayFieldVisibility();
    }
    updateSaveEnabled();
  }
  varyToggleBtn.addEventListener('click', ()=>{
    varyByMonth = !varyByMonth;
    syncVaryToggle();
  });
  syncVaryToggle();

  function close(){
    document.removeEventListener('keydown', onKeydown);
    scrim.remove();
  }
  function onKeydown(e){
    if (e.key === 'Escape') close();
  }
  scrim.addEventListener('click', close);
  cancelBtn.addEventListener('click', close);
  addBtn.addEventListener('click', ()=>{
    if (addBtn.disabled) return;
    const target = { kind: currentKind, category: catInput.value.trim(), subcategory: subInput.value.trim() };
    const freqArg = freqArgFromSelection();
    const amountArg = varyByMonth ? monthAmountInputs.map(inp=>inp.value) : amountInput.value;
    const dayOfMonth = dayInput.value ? Number(dayInput.value) : undefined;
    const ok = isEdit
      ? opts.onSave(opts.editItem, target, freqArg, labelInput.value, amountArg, amountType, pendingLinkedDescriptions, dayOfMonth)
      : opts.onAdd(target, freqArg, labelInput.value, amountArg, amountType, pendingLinkedDescriptions, dayOfMonth);
    if (!ok){
      (varyByMonth ? monthAmountInputs[0] : amountInput).focus();
      return;
    }
    close();
    renderMid();
    renderRight();
  });
  document.addEventListener('keydown', onKeydown);

  document.body.appendChild(scrim);
  labelInput.focus();
}

// Budget editor's "+ Add income"/"+ Add expense" (right panel, a
// subcategory selected in the table): same modal, but writes into
// budgetDraft via addDraftBudgetItem instead, since nothing here is real
// until Save.
function openAddDraftItemModal(){
  if (!budgetSelection) return;
  const { kind, catId, subId } = budgetSelection;
  const list = kind === 'income' ? budgetDraft.income : budgetDraft.expenses;
  const cat = list.find(c=>c.id===catId);
  const sub = cat && cat.subcategories.find(s=>s.id===subId);
  if (!cat || !sub) return;
  openAddBudgetItemModal({
    kind,
    category: cat.name,
    subcategory: sub.name,
    getCategories: draftCategoriesFor,
    onAdd: addDraftBudgetItem,
  });
}

// Opens the same modal pre-filled for editing an existing draft item (see
// renderBudgetItemRow's clickable summary row) — writes back via
// updateDraftBudgetItem instead of adding a new item.
function openEditDraftItemModal(item, sub, cat, kind){
  openAddBudgetItemModal({
    kind,
    category: cat.name,
    subcategory: sub.name,
    editItem: item,
    getCategories: draftCategoriesFor,
    onSave: updateDraftBudgetItem,
  });
}

// Row list for the CURRENT (possibly partial) month specifically, for
// whichever subcategory is selected — mirrors resolveBudgets' current-
// month split exactly, at that one subcategory's own item granularity:
//   - linked items: their own matched transactions, plus a "(remaining)"
//     row for whatever's left of their plan (the spending-cap comparison
//     — see itemMatchedActual).
//   - unlinked items + whatever actual isn't claimed by a linked item: the
//     old whichever's-bigger choice between showing as actual or as
//     planned rows, just scoped to that leftover pool.
//   - per diem items: always a "(remaining)" row for their own remaining
//     days, regardless of actual.
// Built as two separate passes (rather than one interleaved-per-item
// pass) so every real transaction this month lists before any remaining
// budgeted/forecasted amount, regardless of which item produced which.
// Each pass is pushed in item-iteration order, not date order, so both get
// sorted before returning: actualRows by the transaction's own date,
// remainingRows by Day of the month (see sortRowsByDay) — otherwise e.g.
// two linked items matching the same shared description could list their
// actual transactions out of date order relative to each other.
// Shared by renderRightProjectedList (the Year table's Forecast pill) and
// renderRight's Month-view branch (see renderRight), so a selected row's
// current-month drill-down shows the same "actual, then remaining" list
// either way.
function currentMonthProjectedRows(m){
  const currentDay = DATA.currentDay;
  const items = getSelectedBudgetItems();
  const flatItems = items.filter(it=>!isPerDiemItem(it));
  const perDiemItems = items.filter(it=>isPerDiemItem(it));
  const txnRow = (t) => ({ dateLabel: txnDateLabel(t), description: t.description, amount: t.amount, planned: false, _date: t.date });
  const monthTxns = getSelectedTxns(m);
  const linkedItems = flatItems.filter(it=>it.linkedDescriptions && it.linkedDescriptions.length);
  const unlinkedItems = flatItems.filter(it=>!(it.linkedDescriptions && it.linkedDescriptions.length));
  const claimedDescriptions = new Set();
  linkedItems.forEach(it=>it.linkedDescriptions.forEach(d=>claimedDescriptions.add(d)));

  const actualRows = [];
  const remainingRows = [];
  // A transaction description can be linked to more than one item (see
  // descriptionLinksElsewhere) — e.g. a twice-a-month paycheck modeled as
  // two items sharing one linked description. Each real transaction still
  // only ever appears once in the displayed list (tracked by
  // displayedTxns), AND only ever counts as one item's own matched actual
  // (tracked by claimedTxns, in list order — see itemMatchedActual): once
  // the first item's deposit has arrived and claimed it, a later item
  // sharing that description compares against zero matched actual, so its
  // own still-outstanding expected occurrence correctly shows as a
  // "(remaining)" row instead of looking already covered by the other
  // item's deposit.
  const displayedTxns = new Set();
  const claimedTxns = new Set();

  linkedItems.forEach(it=>{
    const matchedTxns = monthTxns.filter(t=>it.linkedDescriptions.includes(t.description));
    matchedTxns.forEach(t=>{
      if (displayedTxns.has(t)) return;
      displayedTxns.add(t);
      actualRows.push(txnRow(t));
    });
    const matched = matchedTxns.reduce((a,t)=>{
      if (claimedTxns.has(t)) return a;
      claimedTxns.add(t);
      return a+t.amount;
    },0);
    const planned = it.monthly[m] || 0;
    if (Math.abs(planned) > Math.abs(matched)){
      const remaining = Math.round((planned-matched)*100)/100;
      if (remaining) remainingRows.push({ dateLabel: budgetedDateLabel(m, it), description: `${it.label} (remaining)`, amount: remaining, planned: true, _day: it.dayOfMonth ? Number(it.dayOfMonth) : Infinity });
    }
  });

  const residualTxns = monthTxns.filter(t=>!claimedDescriptions.has(t.description));
  const residualActual = residualTxns.reduce((a,t)=>a+t.amount,0);
  const unlinkedPlan = unlinkedItems.reduce((a,it)=>a+(it.monthly[m]||0),0);
  if (Math.abs(residualActual) > Math.abs(unlinkedPlan)){
    residualTxns.forEach(t=>actualRows.push(txnRow(t)));
  } else {
    unlinkedItems.forEach(it=>{
      const v = it.monthly[m];
      if (v) remainingRows.push({ dateLabel: budgetedDateLabel(m, it), description: it.label, amount: v, planned: true, _day: it.dayOfMonth ? Number(it.dayOfMonth) : Infinity });
    });
  }

  perDiemItems.forEach(it=>{
    const remainingDays = remainingDaysInMonth(DATA.year, m, currentDay);
    if (remainingDays <= 0) return;
    const rate = Number(it.amount) || 0;
    const v = Math.round(rate * remainingDays * 100)/100;
    if (v) remainingRows.push({ dateLabel: budgetedDateLabel(m, it), description: `${it.label} (remaining)`, amount: v, planned: true, _day: it.dayOfMonth ? Number(it.dayOfMonth) : Infinity });
  });

  const sortedActualRows = actualRows.slice().sort((a,b)=> a._date < b._date ? -1 : a._date > b._date ? 1 : 0);
  return [...sortedActualRows, ...sortRowsByDay(remainingRows)];
}

function renderRightProjectedList(container){
  const cmi = DATA.currentMonthIndex;
  const items = getSelectedBudgetItems();
  const txnRow = (t) => ({ dateLabel: txnDateLabel(t), description: t.description, amount: t.amount, planned: false });
  const rows = [];
  for (let m=0;m<12;m++){
    if (cmi !== null && m === cmi){
      rows.push(...currentMonthProjectedRows(m));
      continue;
    }
    if (cmi !== null && m < cmi){
      getSelectedTxns(m).forEach(t=>rows.push(txnRow(t)));
    } else {
      const monthRows = [];
      items.forEach(it=>{
        const v = it.monthly[m];
        if (v) monthRows.push({ dateLabel: budgetedDateLabel(m, it), description: it.label, amount: v, planned: true, _day: it.dayOfMonth ? Number(it.dayOfMonth) : Infinity });
      });
      rows.push(...sortRowsByDay(monthRows));
    }
  }
  renderRightTxnTable(container, rows);
}

/* ============================================================
   DATA LOADING (CSV + budgets JSON)
   ============================================================ */
function setIOStatus(msg, kind){
  const el = document.getElementById('ioStatus');
  el.textContent = msg;
  el.className = 'io-status' + (kind?' '+kind:'');
}

function recomputeDerived(){
  BUDGETS = resolveBudgets(BUDGETS_RAW, DATA.year, DATA.currentMonthIndex, DATA.currentDay, DATA.transactions);
  ROLL = buildBudgetRollups(BUDGETS, DATA.categories, DATA.incomeSubcats);
}

function loadFromCSVs(files){
  try{
    const allRows = [];
    files.forEach(f => allRows.push(...parseFidelityCSV(f.text, f.name)));
    if (allRows.length === 0) throw new Error('No transaction rows found in the file(s) provided.');
    DATA = aggregate(allRows, files.map(f=>f.name));
    recomputeDerived();
    // The status bar's Transactions chip (driven by DATA.sourceFiles) shows
    // which file(s) are loaded, so no separate "Loaded N transactions..."
    // message is needed on success — only failures get one.
    setIOStatus('');
    renderAll();
  } catch(err){
    setIOStatus('Could not parse CSV: ' + err.message, 'err');
  }
}
async function onCSVPickerChange(e){
  const fileList = Array.from(e.target.files || []);
  if (!fileList.length) return;
  const files = await Promise.all(fileList.map(f => f.text().then(text=>({name:f.name, text}))));
  loadFromCSVs(files);
}

async function onBudgetPickerChange(e){
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  try{
    const text = await file.text();
    const obj = JSON.parse(text);
    BUDGETS_RAW = { Expenses: obj.Expenses || {}, Income: obj.Income || {} };
    budgetFileName = file.name;
    budgetDirty = false;
    recomputeDerived();
    // Same reasoning as loadFromCSVs above — the status bar's Budget chip
    // shows the loaded filename itself, so only failures need a message.
    setIOStatus('');
    renderAll();
  } catch(err){
    setIOStatus('Could not read budgets file: ' + err.message, 'err');
  }
}

// The status bar's Transactions chip "X" — drops the loaded CSV(s)
// entirely and reverts that chip to its empty "Open..." state, rather than
// reopening the picker (see fileChipRemoveBtn/renderTransactionsChip).
function clearTransactions(){
  if (!DATA.sourceFiles.length) return;
  if (!confirm('Remove the loaded transactions?')) return;
  DATA = emptyData();
  recomputeDerived();
  // A month drill-down or the Transactions page itself has nothing left to
  // show once its data is gone, so fall back to the Year view.
  if (timeframe === 'transactions' || typeof timeframe === 'number') timeframe = 'year';
  renderAll();
}

// The status bar's Budget chip "X" — same idea as clearTransactions, but
// warns specifically about losing unsaved edits when the draft is dirty.
function clearBudget(){
  const msg = budgetDirty
    ? 'Discard this budget and its unsaved changes?'
    : 'Remove the loaded budget?';
  if (!confirm(msg)) return;
  BUDGETS_RAW = emptyBudgets();
  budgetFileName = null;
  budgetDirty = false;
  recomputeDerived();
  renderAll();
}

// Every export gets a freshly timestamped filename, regardless of whether
// this budget was loaded from a file, previously exported, or created from
// scratch — e.g. "Budget-2026-09071423.json".
function timestampedBudgetFileName(){
  const d = new Date();
  const pad = n => String(n).padStart(2,'0');
  const mmdd = `${pad(d.getMonth()+1)}${pad(d.getDate())}`;
  const hhmm = `${pad(d.getHours())}${pad(d.getMinutes())}`;
  return `Budget-${d.getFullYear()}-${mmdd}${hhmm}.json`;
}

function downloadBudgetsJSON(){
  const filename = timestampedBudgetFileName();
  const blob = new Blob([JSON.stringify(BUDGETS_RAW, null, 2)], {type:'application/json'});
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(url);
  budgetFileName = filename;
  budgetDirty = false;
  renderStatusBar();
}

async function tryAutoFetch(){
  try{
    const res = await fetch('transactions.csv');
    if (res.ok){
      const text = await res.text();
      loadFromCSVs([{name:'transactions.csv', text}]);
    }
  } catch(e){ /* expected under file:// */ }
  try{
    const res = await fetch('budgets.json');
    if (res.ok){
      const obj = await res.json();
      BUDGETS_RAW = { Expenses: obj.Expenses || {}, Income: obj.Income || {} };
      budgetFileName = 'budgets.json';
      budgetDirty = false;
      recomputeDerived();
      renderAll();
    }
  } catch(e){ /* expected under file:// */ }
}

/* ============================================================
   STATUS BAR (bottom panel) — two independent file chips (Transactions,
   Budget). Rebuilt from scratch on every render rather than patched in
   place: it's cheap (a handful of nodes) and, since it owns the actual
   csvPicker/budgetPicker <input>s, rebuilding is what lets the icon,
   filename, and available actions all stay in sync with
   DATA.sourceFiles/budgetFileName/budgetDirty without separate
   bookkeeping.
   ============================================================ */
function buildFilePickerLabel(labelText, { id, accept, multiple, onChange }){
  const label = document.createElement('label');
  label.className = 'file-chip-action';
  label.textContent = labelText;
  const input = document.createElement('input');
  input.type = 'file';
  input.id = id;
  input.accept = accept;
  if (multiple) input.multiple = true;
  // Disabled for the duration of budget-edit mode, same as every other
  // data-loading control (Import CSV, etc.) — editing a draft while the
  // underlying data shifts under it would be surprising.
  input.disabled = budgetEditMode;
  input.addEventListener('change', onChange);
  label.appendChild(input);
  return label;
}

function fileChipIcon(src){
  const img = document.createElement('img');
  img.className = 'file-chip-icon';
  img.src = src;
  img.alt = '';
  return img;
}

function fileChipRemoveBtn(title, onClick){
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'file-chip-remove';
  btn.title = title;
  btn.innerHTML = `<img src="icons/close.svg" alt="${title}">`;
  // Same reasoning as the file pickers above — removing the loaded file
  // out from under an in-progress edit would be surprising.
  btn.disabled = budgetEditMode;
  btn.addEventListener('click', onClick);
  return btn;
}

function renderTransactionsChip(){
  const el = document.createElement('div');
  const loaded = !!DATA.sourceFiles.length;
  el.className = 'file-chip' + (loaded ? ' loaded' : '');
  el.appendChild(fileChipIcon('icons/transactions.svg'));
  const actions = document.createElement('div');
  actions.className = 'file-chip-actions';
  if (!loaded){
    const label = document.createElement('span');
    label.className = 'file-chip-label';
    label.textContent = 'Transactions';
    el.appendChild(label);
    actions.appendChild(buildFilePickerLabel('Open...', {
      id:'csvPicker', accept:'.csv', multiple:true, onChange:onCSVPickerChange,
    }));
  } else {
    const name = document.createElement('span');
    name.className = 'file-chip-name';
    name.textContent = DATA.sourceFiles.join(', ');
    el.appendChild(name);
    actions.appendChild(fileChipRemoveBtn('Remove transactions', clearTransactions));
  }
  el.appendChild(actions);
  return el;
}

function renderBudgetChip(){
  const el = document.createElement('div');
  // A budget "counts" as loaded for display purposes once it either came
  // from a file or has unexported edits (a from-scratch draft that's been
  // saved at least once) — either way there's now something to Save or
  // remove, so it's no longer the empty "Open.../Create" state.
  const loaded = !!(budgetFileName || budgetDirty);
  el.className = 'file-chip' + (loaded ? ' loaded' : '');
  el.appendChild(fileChipIcon('icons/budget.svg'));
  // The editor's own entry point (see enterBudgetEditor) — lives here so
  // it's reachable regardless of which page/pill is currently showing, not
  // just the Year toolbar's "Budget" pill. Labeled Create/Edit the same way
  // the editor's own header title is (see budgetHasSavedContent), and
  // disabled while already mid-edit so a second click can't silently
  // re-seed the draft from BUDGETS_RAW and drop unsaved changes.
  const hasSaved = budgetHasSavedContent();
  const editBtn = document.createElement('button');
  editBtn.type = 'button';
  editBtn.className = 'file-chip-action' + (hasSaved ? ' chip-edit-btn' : '');
  editBtn.textContent = hasSaved ? 'Edit' : 'Create';
  editBtn.disabled = budgetEditMode;
  editBtn.addEventListener('click', enterBudgetEditor);

  const actions = document.createElement('div');
  actions.className = 'file-chip-actions';
  if (!loaded){
    const label = document.createElement('span');
    label.className = 'file-chip-label';
    label.textContent = 'Budget';
    el.appendChild(label);
    actions.appendChild(buildFilePickerLabel('Open...', {
      id:'budgetPicker', accept:'.json', onChange:onBudgetPickerChange,
    }));
    actions.appendChild(editBtn);
  } else {
    const name = document.createElement('span');
    name.className = 'file-chip-name' + (budgetDirty ? ' dimmed' : '');
    name.textContent = budgetFileName || 'New budget';
    el.appendChild(name);
    if (budgetDirty){
      const edited = document.createElement('span');
      edited.className = 'file-chip-edited';
      edited.textContent = 'edited';
      el.appendChild(edited);
    }
    actions.appendChild(editBtn);
    if (budgetDirty){
      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = 'file-chip-action primary';
      saveBtn.textContent = 'Save';
      saveBtn.addEventListener('click', downloadBudgetsJSON);
      actions.appendChild(saveBtn);
    }
    actions.appendChild(fileChipRemoveBtn('Remove budget', clearBudget));
  }
  el.appendChild(actions);
  return el;
}

// Status-bar entry point for the Charts page's cash-balance anchor (see
// cashBalance/cashBalanceEnabled and the balanceOffset block in
// renderYearNetChart) — lives in the status bar, reachable from any page,
// rather than embedded in that one chart; its actual effect still only
// shows up there (the only page with a cumulative running total to
// re-baseline — see "just relocate the control" in the decision behind
// this chip).
function renderCashBalanceChip(){
  const el = document.createElement('div');
  const loaded = !!cashBalance;
  el.className = 'file-chip' + (loaded ? ' loaded' : '');
  const actions = document.createElement('div');
  actions.className = 'file-chip-actions';
  if (!loaded){
    const label = document.createElement('span');
    label.className = 'file-chip-label';
    label.textContent = 'Cash Balance';
    el.appendChild(label);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'file-chip-action';
    btn.textContent = '+ Set';
    btn.addEventListener('click', openCashBalanceModal);
    actions.appendChild(btn);
  } else {
    const name = document.createElement('span');
    // Dimmed while paused (see the toggle below) rather than hidden —
    // same "still there, just not applied" treatment .file-chip-name.dimmed
    // gives a budget with unexported edits.
    name.className = 'file-chip-name' + (cashBalanceEnabled ? '' : ' dimmed');
    name.innerHTML = `Cash balance: <span class="num ${signCls(cashBalance.amount)}">${fmt(cashBalance.amount)}</span>`;
    el.appendChild(name);

    // Applies/pauses the entered balance on the Charts page without
    // discarding it — e.g. to compare its Cash Balance view against plain
    // Net Cash Flow without having to re-enter the number afterward.
    // Editing or removing the value itself lives in the modal (Edit
    // below), not here.
    const toggle = document.createElement('label');
    toggle.className = 'cash-balance-toggle';
    toggle.title = cashBalanceEnabled ? 'Applied on the Charts page — click to pause' : 'Paused — click to apply';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = cashBalanceEnabled;
    checkbox.addEventListener('change', ()=>{
      cashBalanceEnabled = checkbox.checked;
      renderAll();
    });
    toggle.appendChild(checkbox);
    actions.appendChild(toggle);

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'file-chip-action chip-edit-btn';
    editBtn.textContent = 'Edit';
    editBtn.addEventListener('click', openCashBalanceModal);
    actions.appendChild(editBtn);

    actions.appendChild(fileChipRemoveBtn('Remove cash balance', ()=>{
      cashBalance = null;
      cashBalanceEnabled = true;
      renderAll();
    }));
  }
  el.appendChild(actions);
  return el;
}
function openCashBalanceModal(){
  const year = DATA.year;
  const monthEnds = monthEndDayCounts(year);
  const todayCount = dayOfYearEnd(year, DATA.currentMonthIndex, DATA.currentDay);

  const scrim = document.createElement('div');
  scrim.className = 'modal-scrim';
  const dialog = document.createElement('div');
  dialog.className = 'modal-dialog';
  dialog.addEventListener('click', e=>e.stopPropagation());
  scrim.appendChild(dialog);

  const dTitle = document.createElement('div');
  dTitle.className = 'modal-title';
  dTitle.textContent = 'Current Cash Balance';
  dialog.appendChild(dTitle);

  const field = document.createElement('div');
  field.className = 'modal-field';
  const fieldLabel = document.createElement('div');
  fieldLabel.className = 'modal-field-label';
  fieldLabel.textContent = 'Balance';
  const input = document.createElement('input');
  input.type = 'number';
  input.step = '1';
  input.className = 'modal-pill-input num';
  input.placeholder = '0';
  input.value = cashBalance ? cashBalance.amount : '';
  field.appendChild(fieldLabel);
  field.appendChild(input);
  dialog.appendChild(field);

  const hint = document.createElement('div');
  hint.className = 'modal-hint';
  const { month: tm, day: td } = dateFromDayCount(monthEnds, todayCount);
  // Names the Charts page explicitly now that this modal can be opened
  // from anywhere (see renderCashBalanceChip) rather than from inside
  // that chart itself.
  hint.textContent = `As of ${MONTHS_FULL[tm]} ${td}, ${year} — your latest transaction date. The Charts page's Net Cash Flow chart will show this as your cash balance instead of net cash flow since Jan 1.`;
  dialog.appendChild(hint);

  const actions = document.createElement('div');
  actions.className = 'add-plan-actions';
  if (cashBalance){
    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'file-btn ghost year-chart-balance-remove';
    removeBtn.textContent = 'Remove';
    removeBtn.addEventListener('click', ()=>{
      cashBalance = null;
      cashBalanceEnabled = true;
      close();
      renderAll();
    });
    actions.appendChild(removeBtn);
  }
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'file-btn ghost';
  cancelBtn.textContent = 'Cancel';
  const saveBtn = document.createElement('button');
  saveBtn.type = 'button';
  saveBtn.className = 'file-btn primary';
  saveBtn.textContent = 'Save';
  actions.appendChild(cancelBtn);
  actions.appendChild(saveBtn);
  dialog.appendChild(actions);

  function close(){
    document.removeEventListener('keydown', onKeydown);
    scrim.remove();
  }
  function onKeydown(e){ if (e.key === 'Escape') close(); }
  scrim.addEventListener('click', close);
  cancelBtn.addEventListener('click', close);
  saveBtn.addEventListener('click', ()=>{
    const v = parseFloat(input.value);
    if (!Number.isFinite(v)){ input.focus(); return; }
    cashBalance = { dayCount: todayCount, amount: Math.round(v*100)/100 };
    // Saving is an explicit "apply this" action — re-enables the toggle
    // even if it had been switched off, same as entering a brand new
    // balance always starts enabled.
    cashBalanceEnabled = true;
    close();
    renderAll();
  });
  document.addEventListener('keydown', onKeydown);
  document.body.appendChild(scrim);
  input.focus();
}

function renderStatusBar(){
  const chip = document.getElementById('statusChip');
  chip.innerHTML = '';
  chip.appendChild(renderBudgetChip());
  chip.appendChild(renderTransactionsChip());
  // No "today" to anchor a balance to without any transaction data — same
  // gate the old in-chart control used.
  if (DATA.currentMonthIndex != null) chip.appendChild(renderCashBalanceChip());
}

// Toggles the right panel between its full width and a 3rem collapsed
// rail (see .app.right-collapsed/.right.collapsed in styles.css) — driven
// either by the user clicking #rightPanelCollapseBtn/#rightPanelExpandBtn
// or by renderRight auto-expanding on a fresh selection (see
// rightPanelLastSelectionKey). Two separate fixed-position buttons (rather
// than one button whose position/size/icon got swapped) so the collapse
// animation fades each in/out in place instead of visibly sliding a single
// button across the panel — only the one for the current state stays
// reachable by keyboard/screen reader (see the CSS fading the other one
// out with pointer-events:none).
function setRightPanelCollapsed(collapsed){
  rightPanelCollapsed = collapsed;
  document.querySelector('.app').classList.toggle('right-collapsed', collapsed);
  document.getElementById('rightPanel').classList.toggle('collapsed', collapsed);
  const collapseBtn = document.getElementById('rightPanelCollapseBtn');
  const expandBtn = document.getElementById('rightPanelExpandBtn');
  collapseBtn.tabIndex = collapsed ? -1 : 0;
  collapseBtn.setAttribute('aria-hidden', String(collapsed));
  expandBtn.tabIndex = collapsed ? 0 : -1;
  expandBtn.setAttribute('aria-hidden', String(!collapsed));
  // Collapsed still shows .right-content — .right stays full width and
  // simply slides mostly off-screen (see .right in styles.css) rather
  // than hiding, so most of whatever's inside it sits past the visible
  // 3rem rail. `inert` keeps that off-screen part out of the tab order
  // and away from screen readers without touching how it looks.
  document.getElementById('rightPanelBody').inert = collapsed;
}
document.getElementById('rightPanelCollapseBtn').addEventListener('click', ()=>{
  setRightPanelCollapsed(true);
});
document.getElementById('rightPanelExpandBtn').addEventListener('click', ()=>{
  setRightPanelCollapsed(false);
});

/* ============================================================
   BOOTSTRAP
   ============================================================ */
function renderAll(){
  renderLeftNav();
  renderStatusBar();
  // renderAll() is always a real page change (new timeframe/tab/mode, a
  // fresh CSV/budget load, ...) so — unlike an in-place update such as
  // selecting or expanding a row — it should start scrolled to the top
  // rather than preserving wherever the previous view happened to be.
  renderMid({ resetScroll: true });
  renderRight();
}
renderAll();
tryAutoFetch();

/* ============================================================
   SCROLLBAR AUTO-HIDE
   Panels keep their scrollbar hidden at rest and only reveal it
   while actively being scrolled (see .scrolling in styles.css).
   ============================================================ */
(function initScrollbarAutoHide(){
  const HIDE_DELAY_MS = 600;
  const hideTimers = new WeakMap();
  // Delegated on document (capture phase) rather than attached to each
  // .panel/.table-scroll/.right-content directly: 'scroll' doesn't bubble,
  // but a capture listener still sees it on its way down, and this way it
  // also covers .table-scroll/.right-content wrappers, which are recreated
  // on every render.
  document.addEventListener('scroll', (e) => {
    const el = e.target;
    if (!(el instanceof Element) || !el.matches('.panel, .table-scroll, .right-content')) return;
    el.classList.add('scrolling');
    clearTimeout(hideTimers.get(el));
    hideTimers.set(el, setTimeout(() => el.classList.remove('scrolling'), HIDE_DELAY_MS));
  }, {passive:true, capture:true});
})();
