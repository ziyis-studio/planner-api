import type { SupabaseClient } from "@supabase/supabase-js";
import { ApiError } from "./repository.js";
import {
  financeLedgerSchema,
  financeSnapshotSchema,
  financeCommandSchema,
  financeQuerySchema,
  financeCsv,
} from "./domain/finance.js";
import type {
  FinanceQuery,
  FinanceCommand,
  financeSnapshot,
} from "./domain/finance.js";
function check(error: { code?: string; message?: string } | null) {
  if (!error) return;
  const code = error.code || "";
  throw new ApiError(
    code === "PT401"
      ? 401
      : code === "PT404"
        ? 404
        : code === "PT409" || code === "23505"
          ? 409
          : code === "PT422" || code === "23514" || code === "23503"
            ? 422
            : 503,
    "finance_error",
    code.startsWith("PT")
      ? error.message || "Ledger request failed."
      : code === "23505"
        ? "An account with this name already exists."
        : code === "23503"
          ? "This account is still referenced by an entry."
          : code === "23514"
            ? "Check the amount, date and accounts."
            : "The ledger is unavailable. Your saved records are kept.",
  );
}
export function financeRepository(client: SupabaseClient) {
  async function loadLedger() {
    const { data, error } = await client.rpc("planner_finance_export");
    check(error);
    return financeLedgerSchema.parse(data);
  }

  return {
    async snapshot(raw: FinanceQuery) {
      const query = financeQuerySchema.parse(raw);
      const { data, error } = await client.rpc("planner_finance_snapshot", {
        query,
      });
      check(error);
      const parsed = financeSnapshotSchema.safeParse(data);
      if (!parsed.success)
        throw new ApiError(
          503,
          "finance_response_invalid",
          "The ledger could not be read. Saved records are kept.",
        );
      return parsed.data;
    },
    async execute(raw: FinanceCommand) {
      const command = financeCommandSchema.parse(raw);
      const { error } = await client.rpc("planner_finance_apply", { command });
      check(error);
    },
    async backup() {
      const data = await loadLedger();
      if (Buffer.byteLength(JSON.stringify(data), "utf8") > 3_500_000)
        throw new ApiError(
          422,
          "export_limit",
          "Ledger backup metadata exceeds 3.5 MB. Export filtered CSV files to keep a copy.",
        );
      return data;
    },
    async csv(query: FinanceQuery) {
      return financeCsv(await loadLedger(), query);
    },
  };
}
