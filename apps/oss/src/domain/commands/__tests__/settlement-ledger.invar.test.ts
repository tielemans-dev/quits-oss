import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, describe, expect, it } from "vitest"
import { shutdownZ3, verifyFlowFiles } from "invar-ts/verifier"
import { QuitsSettlementFlow } from "./settlement-ledger.flow"

const FLOW_FILE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "settlement-ledger.flow.ts",
)

describe("settlement & credit-note formal invariants (invar-ts)", () => {
  afterAll(async () => {
    await shutdownZ3()
  })

  it("proves all 6 ledger invariants across all positive amounts with zero dead transitions", async () => {
    const [report] = await verifyFlowFiles([FLOW_FILE])
    expect(report).toBeDefined()
    expect(report.results.every((r) => r.status === "proven")).toBe(true)
    expect(report.reachability.every((r) => r.reachable)).toBe(true)
  })

  it("executes settlement transitions consistently at runtime", () => {
    let inst = QuitsSettlementFlow.init({ invoiceTotal: 10000, receiptGross: 15000 })
    inst = QuitsSettlementFlow.step(inst, "allocateReceipt", { args: { amount: 6000 } })
    expect(inst.s.status).toBe("sent")
    expect(QuitsSettlementFlow.derive(inst)).toEqual({
      available: 9000,
      payableTotal: 10000,
      balanceDue: 4000,
    })
    inst = QuitsSettlementFlow.step(inst, "issueCreditNote", { args: { amount: 4000 } })
    expect(inst.s.status).toBe("paid")
    expect(QuitsSettlementFlow.checkInvariants(inst)).toEqual({ ok: true })
  })
})
