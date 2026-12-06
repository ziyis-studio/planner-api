import { expect, test, vi } from "vitest";
import { createApi } from "../src/app";
import type { ApiRepository } from "../src/repository";
const query = { month: "2026-12", currency: "MYR" };
const ledger = { accounts: [], entries: [], budgets: [] };
test("finance authenticates, picks only supported filters and does not change the workspace", async () => {
  const snapshot = vi.fn(async () => ({ accounts: [], entries: [] })),
    execute = vi.fn(async () => {}),
    auth = vi.fn(
      async () =>
        ({
          finance: { snapshot, execute },
          load: vi.fn(),
        }) as unknown as ApiRepository,
    );
  const app = createApi(auth);
  expect(
    (await app(new Request("http://api/v1/finance?month=2026-12"))).status,
  ).toBe(401);
  expect(auth).not.toHaveBeenCalled();
  const headers = {
    Authorization: "Bearer fixture",
    "Content-Type": "application/json",
  };
  expect(
    (
      await app(
        new Request(
          "http://api/v1/finance?month=2026-12&path=finance&route=/v1/finance",
          { headers },
        ),
      )
    ).status,
  ).toBe(200);
  expect(snapshot).toHaveBeenCalledExactlyOnceWith({
    ...query,
    kind: "all",
    q: "",
    offset: 0,
  });
  expect(
    (await app(new Request("http://api/v1/finance?month=bad", { headers })))
      .status,
  ).toBe(422);
  const invalid = await app(
    new Request("http://api/v1/finance", {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "budget.set",
        budget: { month: "2026-12", currency: "MYR", amountMinor: 1.25 },
      }),
    }),
  );
  expect(invalid.status).toBe(422);
  expect(execute).not.toHaveBeenCalled();
});
test("sample mode runs server ledger rules without authentication or a database write", async () => {
  const auth = vi.fn(),
    app = createApi(auth),
    headers = { "Content-Type": "application/json" },
    id = crypto.randomUUID();
  const r = await app(
    new Request("http://api/v1/sample/finance", {
      method: "POST",
      headers,
      body: JSON.stringify({
        ledger,
        query,
        command: {
          type: "account.save",
          expectedVersion: 0,
          account: {
            id,
            name: "Cash",
            kind: "cash",
            currency: "MYR",
            openingMinor: 30,
            archived: false,
          },
        },
      }),
    }),
  );
  expect(r.status).toBe(200);
  const data = (await r.json()).data;
  expect(data.snapshot.summary.balanceMinor).toBe(30);
  expect(data.ledger.accounts).toHaveLength(1);
  expect(auth).not.toHaveBeenCalled();
  expect(
    (
      await app(
        new Request("http://api/v1/sample/finance", {
          method: "POST",
          headers,
          body: JSON.stringify({
            ledger: {
              ...ledger,
              accounts: [{ ...data.ledger.accounts[0], openingMinor: 0.01 }],
            },
            query,
          }),
        }),
      )
    ).status,
  ).toBe(422);
});
