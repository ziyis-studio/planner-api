import { createHash } from "node:crypto";
import { z } from "zod";
import { isDay } from "./time.js";
import { ApiError } from "../repository.js";
export const financeCurrencies = [
  "MYR",
  "USD",
  "SGD",
  "CNY",
  "EUR",
  "GBP",
] as const;
const money = z.number().int().min(0).max(100_000_000_000);
const signedMoney = z.number().int().min(-100_000_000_000).max(100_000_000_000);
const month = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
  .refine((v) => +v.slice(0, 4) >= 1900 && +v.slice(0, 4) <= 9998);
export const financeAccountSchema = z.strictObject({
  id: z.uuid(),
  name: z.string().trim().min(1).max(60),
  kind: z.enum(["cash", "bank", "ewallet", "other"]),
  currency: z.enum(financeCurrencies),
  openingMinor: signedMoney,
  archived: z.boolean(),
  version: z.number().int().positive().max(2147483647),
});
const entryBase = z.strictObject({
  id: z.uuid(),
  kind: z.enum(["expense", "income", "transfer"]),
  amountMinor: money.refine((v) => v > 0),
  date: z
    .string()
    .refine(isDay)
    .refine((v) => +v.slice(0, 4) >= 1900 && +v.slice(0, 4) <= 9998),
  accountId: z.uuid(),
  toAccountId: z.uuid().nullable(),
  category: z.string().trim().min(1).max(60).nullable(),
  note: z.string().trim().max(1000),
  version: z.number().int().positive().max(2147483647),
});
const entryRules = (
  v: {
    kind: string;
    accountId: string;
    toAccountId: string | null;
    category: string | null;
  },
  c: z.RefinementCtx,
) => {
  if (
    v.kind === "transfer"
      ? !v.toAccountId || v.toAccountId === v.accountId || v.category !== null
      : v.toAccountId !== null || !v.category
  )
    c.addIssue({
      code: "custom",
      message: "Choose a category, or two different accounts for a transfer.",
    });
};
export const financeEntrySchema = entryBase.superRefine(entryRules);
export const financeBudgetSchema = z.strictObject({
  month,
  currency: z.enum(financeCurrencies),
  amountMinor: money,
});
export const financeLedgerSchema = z
  .strictObject({
    accounts: z.array(financeAccountSchema).max(100),
    entries: z.array(financeEntrySchema).max(20000),
    budgets: z.array(financeBudgetSchema).max(2000),
  })
  .superRefine((v, c) => {
    const accounts = new Map(v.accounts.map((a) => [a.id, a]));
    if (
      accounts.size !== v.accounts.length ||
      new Set(v.accounts.map((a) => a.name.toLowerCase())).size !==
        v.accounts.length ||
      new Set(v.entries.map((e) => e.id)).size !== v.entries.length ||
      new Set(v.budgets.map((b) => b.month + ":" + b.currency)).size !==
        v.budgets.length
    )
      c.addIssue({ code: "custom", message: "Duplicate ledger identities." });
    for (const e of v.entries) {
      const a = accounts.get(e.accountId),
        b = e.toAccountId ? accounts.get(e.toAccountId) : null;
      if (!a || (e.kind === "transfer" && (!b || a.currency !== b.currency)))
        c.addIssue({
          code: "custom",
          message: "An entry references an invalid account.",
        });
    }
  });
export const financeQuerySchema = z.strictObject({
  month,
  currency: z.enum(financeCurrencies).default("MYR"),
  kind: z.enum(["all", "expense", "income", "transfer"]).default("all"),
  accountId: z.uuid().optional(),
  category: z.string().trim().max(60).optional(),
  q: z.string().trim().max(200).default(""),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
});
const expected = z.number().int().min(0).max(2147483646);
export const financeCommandSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("account.save"),
    account: financeAccountSchema.omit({ version: true }),
    expectedVersion: expected,
  }),
  z.strictObject({
    type: z.literal("account.delete"),
    id: z.uuid(),
    expectedVersion: expected,
  }),
  z.strictObject({
    type: z.literal("entry.save"),
    entry: entryBase.omit({ version: true }).superRefine(entryRules),
    expectedVersion: expected,
  }),
  z.strictObject({
    type: z.literal("entry.delete"),
    id: z.uuid(),
    expectedVersion: expected,
  }),
  z.strictObject({
    type: z.literal("budget.set"),
    budget: financeBudgetSchema,
  }),
  z.strictObject({
    type: z.literal("restore"),
    ledger: financeLedgerSchema,
    asCopy: z.boolean().default(false),
    restoreKey: z.uuid().default(() => crypto.randomUUID()),
  }),
]);
export type FinanceLedger = z.infer<typeof financeLedgerSchema>;
export type FinanceAccount = z.infer<typeof financeAccountSchema>;
export type FinanceEntry = z.infer<typeof financeEntrySchema>;
export type FinanceQuery = z.output<typeof financeQuerySchema>;
export type FinanceCommand = z.infer<typeof financeCommandSchema>;
export function financeSnapshot(
  ledger: FinanceLedger,
  q: FinanceQuery,
  limit = 50,
) {
  const accounts = ledger.accounts.map((a) => ({
    ...a,
    balanceMinor:
      a.openingMinor +
      ledger.entries.reduce(
        (sum, e) =>
          sum +
          (e.accountId === a.id
            ? e.kind === "income"
              ? e.amountMinor
              : -e.amountMinor
            : 0) +
          (e.toAccountId === a.id ? e.amountMinor : 0),
        0,
      ),
  }));
  const currencyIds = new Set(
    accounts.filter((a) => a.currency === q.currency).map((a) => a.id),
  );
  const entries = ledger.entries.filter((e) => currencyIds.has(e.accountId));
  const monthly = entries.filter((e) => e.date.startsWith(q.month));
  const total = (rows: FinanceEntry[], kind: string) =>
    rows.filter((e) => e.kind === kind).reduce((n, e) => n + e.amountMinor, 0);
  const filtered = monthly
    .filter(
      (e) =>
        (q.kind === "all" || e.kind === q.kind) &&
        (!q.accountId ||
          e.accountId === q.accountId ||
          e.toAccountId === q.accountId) &&
        (!q.category || e.category === q.category) &&
        (!q.q ||
          [
            e.note,
            e.category,
            accounts.find((a) => a.id === e.accountId)?.name,
            accounts.find((a) => a.id === e.toAccountId)?.name,
          ].some((v) => v?.toLowerCase().includes(q.q.toLowerCase()))),
    )
    .sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
  const categories = new Map<string, number>();
  for (const e of monthly)
    if (e.kind === "expense")
      categories.set(
        e.category!,
        (categories.get(e.category!) || 0) + e.amountMinor,
      );
  const trend = Array.from({ length: 6 }, (_, i) => {
    const d = new Date(q.month + "-01T00:00:00Z");
    d.setUTCMonth(d.getUTCMonth() + i - 5);
    const m = d.toISOString().slice(0, 7),
      rows = entries.filter((e) => e.date.startsWith(m));
    return {
      month: m,
      incomeMinor: total(rows, "income"),
      expenseMinor: total(rows, "expense"),
    };
  });
  return {
    month: q.month,
    currency: q.currency,
    accounts,
    entries: filtered.slice(q.offset, q.offset + limit),
    total: filtered.length,
    summary: {
      incomeMinor: total(monthly, "income"),
      expenseMinor: total(monthly, "expense"),
      balanceMinor: accounts
        .filter((a) => a.currency === q.currency)
        .reduce((n, a) => n + a.balanceMinor, 0),
      budgetMinor:
        ledger.budgets.find(
          (b) => b.month === q.month && b.currency === q.currency,
        )?.amountMinor || 0,
    },
    categories: [...categories]
      .map(([name, amountMinor]) => ({ name, amountMinor }))
      .sort((a, b) => b.amountMinor - a.amountMinor),
    categoryOptions: [
      ...new Map(
        ledger.entries
          .filter((e) => e.kind !== "transfer")
          .map((e) => [
            e.kind + ":" + e.category,
            { kind: e.kind, name: e.category! },
          ]),
      ).values(),
    ],
    trend,
  };
}
export function applyFinance(
  ledger: FinanceLedger,
  command: FinanceCommand,
): FinanceLedger {
  const next = structuredClone(ledger);
  const fail = (message: string, code = 422): never => {
    throw new ApiError(code, "finance_error", message);
  };
  const version = (old: { version: number } | undefined, v: number) => {
    if ((old?.version || 0) !== v)
      fail("This record changed elsewhere. Reload before trying again.", 409);
  };
  if (command.type === "account.save") {
    const a = command.account,
      old = next.accounts.find((v) => v.id === a.id);
    version(old, command.expectedVersion);
    if (
      next.accounts.some(
        (v) => v.id !== a.id && v.name.toLowerCase() === a.name.toLowerCase(),
      )
    )
      fail("An account with this name already exists.", 409);
    if (
      old &&
      old.currency !== a.currency &&
      next.entries.some((e) => e.accountId === a.id || e.toAccountId === a.id)
    )
      fail("An account with entries must keep its currency.", 409);
    if (!old && next.accounts.length >= 100)
      fail("You can have up to 100 accounts.");
    next.accounts = next.accounts
      .filter((v) => v.id !== a.id)
      .concat({ ...a, version: (old?.version || 0) + 1 });
  } else if (command.type === "account.delete") {
    const old = next.accounts.find((v) => v.id === command.id);
    if (!old) fail("Account not found.", 404);
    version(old, command.expectedVersion);
    if (
      next.entries.some(
        (e) => e.accountId === command.id || e.toAccountId === command.id,
      )
    )
      fail("This account has entries. Archive it to keep your history.", 409);
    next.accounts = next.accounts.filter((v) => v.id !== command.id);
  } else if (command.type === "entry.save") {
    const e = command.entry,
      old = next.entries.find((v) => v.id === e.id);
    version(old, command.expectedVersion);
    const a = next.accounts.find((a) => a.id === e.accountId),
      b = next.accounts.find((a) => a.id === e.toAccountId);
    if (!a || (e.kind === "transfer" && (!b || b.currency !== a.currency)))
      fail("Transfers need two accounts in the same currency.");
    if (
      (a!.archived && old?.accountId !== a!.id) ||
      (b?.archived && old?.toAccountId !== b.id)
    )
      fail("Choose an active account.");
    next.entries = next.entries
      .filter((v) => v.id !== e.id)
      .concat({ ...e, version: (old?.version || 0) + 1 });
  } else if (command.type === "entry.delete") {
    const old = next.entries.find((v) => v.id === command.id);
    if (!old) fail("Entry not found.", 404);
    version(old, command.expectedVersion);
    next.entries = next.entries.filter((v) => v.id !== command.id);
  } else if (command.type === "budget.set") {
    next.budgets = next.budgets
      .filter(
        (b) =>
          b.month !== command.budget.month ||
          b.currency !== command.budget.currency,
      )
      .concat(command.budget);
  } else {
    const mapping = new Map<string, string>();
    for (const a of command.ledger.accounts) {
      const id = command.asCopy
        ? copyId(command.restoreKey, "account", a.id)
        : a.id;
      mapping.set(a.id, id);
      const old = next.accounts.find((v) => v.id === id);
      if (old && old.currency !== a.currency)
        fail(
          "An existing account has a different currency from this backup.",
          409,
        );
      if (!old)
        next.accounts.push({
          ...a,
          id,
          name: command.asCopy
            ? a.name.slice(0, 46) + " · " + id.slice(0, 6)
            : a.name,
        });
    }
    for (const e of command.ledger.entries) {
      const id = command.asCopy
        ? copyId(command.restoreKey, "entry", e.id)
        : e.id;
      if (!next.entries.some((v) => v.id === id))
        next.entries.push({
          ...e,
          id,
          accountId: mapping.get(e.accountId)!,
          toAccountId: e.toAccountId ? mapping.get(e.toAccountId)! : null,
        });
    }
    for (const b of command.ledger.budgets)
      if (
        !next.budgets.some(
          (v) => v.month === b.month && v.currency === b.currency,
        )
      )
        next.budgets.push(b);
  }
  return financeLedgerSchema.parse(next);
}
export function financeCsv(ledger: FinanceLedger, q: FinanceQuery) {
  const clean = (v: string) =>
    '"' +
    (/^[\s]*[=+\-@\t\r]/.test(v) ? "'" + v : v).replaceAll('"', '""') +
    '"';
  const page = financeSnapshot(ledger, { ...q, offset: 0 }, 10001);
  if (page.total > 10000)
    throw new ApiError(
      422,
      "export_limit",
      "Export up to 10,000 entries at a time. Narrow your filters.",
    );
  const rows = page.entries;
  const names = new Map(ledger.accounts.map((a) => [a.id, a.name]));
  const csv =
    "\uFEFF" +
    [
      [
        "Date",
        "Type",
        "Amount",
        "Currency",
        "Category",
        "Account",
        "To account",
        "Note",
      ].join(","),
      ...rows.map((e) =>
        [
          e.date,
          e.kind,
          (((e.kind === "expense" ? -1 : 1) * e.amountMinor) / 100).toFixed(2),
          q.currency,
          e.category || "",
          names.get(e.accountId) || "",
          names.get(e.toAccountId || "") || "",
          e.note,
        ]
          .map((value, index) =>
            index === 2 ? '"' + value + '"' : clean(value),
          )
          .join(","),
      ),
    ].join("\r\n");
  if (Buffer.byteLength(csv, "utf8") > 3_500_000)
    throw new ApiError(
      422,
      "export_limit",
      "This export exceeds 3.5 MB. Narrow the month, account or search filters.",
    );
  return csv;
}

function copyId(key: string, kind: string, id: string) {
  const h = createHash("md5")
    .update(key + ":" + kind + ":" + id)
    .digest("hex");
  return (
    h.slice(0, 8) +
    "-" +
    h.slice(8, 12) +
    "-4" +
    h.slice(13, 16) +
    "-8" +
    h.slice(17, 20) +
    "-" +
    h.slice(20)
  );
}

export const financeSnapshotSchema = z.object({
  month: z.string(),
  currency: z.enum(financeCurrencies),
  accounts: z.array(
    financeAccountSchema.extend({ balanceMinor: z.number().int() }),
  ),
  entries: z.array(financeEntrySchema),
  total: z.number().int().min(0),
  summary: z.object({
    incomeMinor: z.number().int().min(0),
    expenseMinor: z.number().int().min(0),
    balanceMinor: z.number().int(),
    budgetMinor: money,
  }),
  categories: z.array(
    z.object({ name: z.string(), amountMinor: z.number().int().min(0) }),
  ),
  categoryOptions: z.array(z.object({ kind: z.string(), name: z.string() })),
  trend: z.array(
    z.object({
      month: z.string(),
      incomeMinor: z.number().int().min(0),
      expenseMinor: z.number().int().min(0),
    }),
  ),
});
