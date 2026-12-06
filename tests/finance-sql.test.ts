import { PGlite } from "@electric-sql/pglite";
import { readFile } from "node:fs/promises";
import { beforeAll, afterAll, test, expect } from "vitest";
import {
  applyFinance,
  financeSnapshot,
  financeQuerySchema,
  financeCommandSchema,
  financeLedgerSchema,
  financeCsv,
} from "../src/domain/finance";
const db = new PGlite(),
  owner = crypto.randomUUID(),
  other = crypto.randomUUID();
let ledger = { accounts: [], entries: [], budgets: [] } as ReturnType<
  typeof financeLedgerSchema.parse
>;
const editable = ({ version, ...fields }: any) => fields;
const query = financeQuerySchema.parse({ month: "2026-12", currency: "MYR" });
beforeAll(async () => {
  await db.exec(
    `create role anon nologin;create role authenticated nologin;create schema auth;create table auth.users(id uuid primary key);create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;grant usage on schema public,auth to authenticated,anon;`,
  );
  await db.exec(
    await readFile(
      new URL(
        "../supabase/migrations/20261206173859_finance_ledger.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  await db.query("insert into auth.users(id) values($1),($2)", [owner, other]);
  await db.exec("set role authenticated");
  await db.query("select set_config('request.jwt.claim.sub',$1,false)", [
    owner,
  ]);
}, 30000);
afterAll(() => db.close());
async function command(raw: unknown) {
  const c = financeCommandSchema.parse(raw);
  const next = applyFinance(ledger, c);
  await db.query("select public.planner_finance_apply($1::jsonb)", [
    JSON.stringify(c),
  ]);
  ledger = next;
}
async function snapshot(q = query) {
  return (
    await db.query<any>(
      "select public.planner_finance_snapshot($1::jsonb) as data",
      [JSON.stringify(q)],
    )
  ).rows[0].data;
}
test("balances, transfers, monthly filtering, budgets and exact cents agree with the server model", async () => {
  const a = crypto.randomUUID(),
    b = crypto.randomUUID(),
    usd = crypto.randomUUID();
  for (const [id, name, currency, openingMinor] of [
    [a, "Cash", "MYR", 10000],
    [b, "Bank", "MYR", 50000],
    [usd, "USD", "USD", 1000],
  ] as const)
    await command({
      type: "account.save",
      expectedVersion: 0,
      account: {
        id,
        name,
        currency,
        kind: "cash",
        openingMinor,
        archived: false,
      },
    });
  for (const [kind, amountMinor, accountId, toAccountId, category, date] of [
    ["expense", 10, a, null, "Food", "2026-12-01"],
    ["expense", 20, a, null, "Food", "2026-12-02"],
    ["income", 10000, b, null, "Allowance", "2026-12-03"],
    ["transfer", 2000, b, a, null, "2026-12-04"],
    ["income", 900, usd, null, "Other", "2026-12-05"],
    ["expense", 100, a, null, "Food", "2026-11-30"],
  ] as const)
    await command({
      type: "entry.save",
      expectedVersion: 0,
      entry: {
        id: crypto.randomUUID(),
        kind,
        amountMinor,
        accountId,
        toAccountId,
        category,
        date,
        note: '=formula, "quoted"\ntext',
      },
    });
  await command({
    type: "budget.set",
    budget: { month: "2026-12", currency: "MYR", amountMinor: 20000 },
  });
  const sql = await snapshot(),
    js = financeSnapshot(ledger, query);
  expect(sql.summary).toEqual(js.summary);
  expect(sql.summary).toEqual({
    incomeMinor: 10000,
    expenseMinor: 30,
    balanceMinor: 69870,
    budgetMinor: 20000,
  });
  expect(sql.total).toBe(4);
  expect(sql.categories).toEqual([{ name: "Food", amountMinor: 30 }]);
  expect(sql.trend).toEqual(js.trend);
  for (const account of sql.accounts)
    expect(account.balanceMinor).toBe(
      js.accounts.find((a) => a.id === account.id)!.balanceMinor,
    );
  expect((await snapshot({ ...query, accountId: a })).total).toBe(3);
  expect((await snapshot({ ...query, q: "formula" })).total).toBe(4);
  expect((await snapshot({ ...query, q: "%" })).total).toBe(0);
  const entry = ledger.entries[0];
  await command({
    type: "entry.save",
    entry: { ...editable(entry), amountMinor: 15 },
    expectedVersion: 1,
  });
  await expect(
    db.query("select public.planner_finance_apply($1::jsonb)", [
      JSON.stringify({
        type: "entry.delete",
        id: entry.id,
        expectedVersion: 1,
      }),
    ]),
  ).rejects.toThrow(/changed elsewhere/);
  await command({ type: "entry.delete", id: entry.id, expectedVersion: 2 });
  expect((await snapshot()).summary.expenseMinor).toBe(20);
  expect(financeCsv(ledger, query)).toContain('"\'=formula, ""quoted""\ntext"');
});
test("RLS, composite ownership links and direct table writes reject cross-owner or cross-currency records", async () => {
  const a = ledger.accounts[0],
    usd = ledger.accounts.find((a) => a.currency === "USD")!;
  await expect(
    db.query(
      "insert into public.finance_entries(id,kind,amount_minor,entry_date,account_id,to_account_id) values($1,'transfer',1,'2026-12-01',$2,$3)",
      [crypto.randomUUID(), a.id, usd.id],
    ),
  ).rejects.toThrow(/same currency/);
  await expect(
    db.query("update public.finance_accounts set currency='USD' where id=$1", [
      a.id,
    ]),
  ).rejects.toThrow(/keep its currency/);
  await expect(
    db.query("update public.finance_accounts set owner_id=$1 where id=$2", [
      other,
      a.id,
    ]),
  ).rejects.toThrow();
  await db.query("select set_config('request.jwt.claim.sub',$1,false)", [
    other,
  ]);
  expect((await snapshot()).accounts).toHaveLength(0);
  await expect(
    db.query(
      "insert into public.finance_entries(id,kind,amount_minor,entry_date,account_id,category) values($1,'expense',1,'2026-12-01',$2,'Food')",
      [crypto.randomUUID(), a.id],
    ),
  ).rejects.toThrow();
  await db.exec("set role anon");
  await expect(
    db.query("select public.planner_finance_export()"),
  ).rejects.toThrow();
  await db.exec("set role authenticated");
  await db.query("select set_config('request.jwt.claim.sub',$1,false)", [
    owner,
  ]);
});
test("archive retains history, restore is atomic/idempotent, copies keep links and preserve existing edits", async () => {
  const a = ledger.accounts[0];
  await command({
    type: "account.save",
    account: { ...editable(a), archived: true },
    expectedVersion: 1,
  });
  await expect(
    db.query("select public.planner_finance_apply($1::jsonb)", [
      JSON.stringify({
        type: "entry.save",
        expectedVersion: 0,
        entry: {
          id: crypto.randomUUID(),
          kind: "expense",
          amountMinor: 1,
          date: "2026-12-01",
          accountId: a.id,
          toAccountId: null,
          category: "Food",
          note: "",
        },
      }),
    ]),
  ).rejects.toThrow(/active account/);
  const backup = (
    await db.query<any>("select public.planner_finance_export() data")
  ).rows[0].data;
  financeLedgerSchema.parse(backup);
  await db.query("select set_config('request.jwt.claim.sub',$1,false)", [
    other,
  ]);
  await db.query("select public.planner_finance_apply($1::jsonb)", [
    JSON.stringify({ type: "restore", ledger: backup }),
  ]);
  expect((await snapshot()).summary).toEqual(
    (await financeSnapshot(ledger, query)).summary,
  );
  const changed = backup.entries.find((e: any) =>
    ledger.accounts.some(
      (a) => a.id === e.accountId && a.currency === query.currency,
    ),
  );
  const { version, ...fields } = changed;
  await db.query("select public.planner_finance_apply($1::jsonb)", [
    JSON.stringify({
      type: "entry.save",
      expectedVersion: version,
      entry: { ...fields, amountMinor: changed.amountMinor + 10 },
    }),
  ]);
  await db.query("select public.planner_finance_apply($1::jsonb)", [
    JSON.stringify({ type: "restore", ledger: backup }),
  ]);
  expect(
    (await snapshot()).entries.find((e: any) => e.id === changed.id)
      .amountMinor,
  ).toBe(changed.amountMinor + 10);
  expect((await snapshot()).accounts).toHaveLength(3);
  const copyCommand = {
    type: "restore",
    ledger: backup,
    asCopy: true,
    restoreKey: crypto.randomUUID(),
  };
  const predicted = applyFinance(
    ledger,
    financeCommandSchema.parse(copyCommand),
  );
  await db.query("select public.planner_finance_apply($1::jsonb)", [
    JSON.stringify(copyCommand),
  ]);
  await db.query("select public.planner_finance_apply($1::jsonb)", [
    JSON.stringify(copyCommand),
  ]);
  expect(new Set((await snapshot()).accounts.map((a: any) => a.id))).toEqual(
    new Set(predicted.accounts.map((a) => a.id)),
  );
  expect((await snapshot()).accounts).toHaveLength(6);
  expect((await snapshot()).total).toBe(6);
});
test("pagination counts all filtered entries while overview totals cover the whole month", async () => {
  const bank = ledger.accounts.find((a) => a.name === "Bank")!;
  for (let i = 0; i < 55; i++)
    await db.query(
      "insert into public.finance_entries(id,kind,amount_minor,entry_date,account_id,category,note) values($1,'expense',1,'2027-01-15',$2,'Food',$3)",
      [crypto.randomUUID(), bank.id, "Page " + i],
    );
  const first = await snapshot({ ...query, month: "2027-01" }),
    second = await snapshot({ ...query, month: "2027-01", offset: 50 });
  expect(first.entries).toHaveLength(50);
  expect(second.entries).toHaveLength(5);
  expect(first.total).toBe(55);
  expect(first.summary.expenseMinor).toBe(55);
  expect(second.summary).toEqual(first.summary);
  expect(
    new Set([...first.entries, ...second.entries].map((e) => e.id)).size,
  ).toBe(55);
});
