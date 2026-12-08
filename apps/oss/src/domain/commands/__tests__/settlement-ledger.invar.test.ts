import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, describe, expect, it } from "vitest"
import { checkSourceAnchors } from "invar-ts"
import { ConformanceError, assertTraceConforms, createConformanceTracker } from "invar-ts/test"
import { shutdownZ3, verifyFlowFiles } from "invar-ts/verifier"
import { Prisma } from "../../../../generated/prisma/client"
import { computeSettlement, settledInvoiceStatus } from "../../documents/settlement"
import { receiptBalanceFromTotals } from "../settlements"
import { QuitsSettlementFlow } from "./settlement-ledger.flow"

const FLOW_FILE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "settlement-ledger.flow.ts",
)
const REPO_ROOT = path.resolve(path.dirname(FLOW_FILE), "../../../../../..")

const NOW = new Date("2026-12-01T12:00:00Z")
const DUE_DATE = new Date("2026-12-31T12:00:00Z")

type ProductionLedgerState = {
  invoiceTotal: Prisma.Decimal
  receiptGross: Prisma.Decimal
  status: "sent" | "paid" | "credited"
  amountPaid: Prisma.Decimal
  amountCredited: Prisma.Decimal
  receiptAllocated: Prisma.Decimal
  receiptRefunded: Prisma.Decimal
  receiptReversed: boolean
}

function observeProductionState(ledger: ProductionLedgerState) {
  const settlement = computeSettlement({
    totalGross: ledger.invoiceTotal,
    amountPaid: ledger.amountPaid,
    amountCredited: ledger.amountCredited,
  })
  const status = settledInvoiceStatus({
    currentStatus: ledger.status,
    dueDate: DUE_DATE,
    now: NOW,
    settlement,
  }) as "sent" | "paid" | "credited"
  const receipt = receiptBalanceFromTotals(
    { grossAmount: ledger.receiptGross, reversedAt: ledger.receiptReversed ? NOW : null },
    ledger.receiptAllocated,
    ledger.receiptRefunded,
  )
  return {
    snapshot: {
      status,
      amountPaid: settlement.amountPaid.toNumber(),
      amountCredited: settlement.amountCredited.toNumber(),
      receiptAllocated: receipt.allocated.toNumber(),
      receiptRefunded: receipt.refunded.toNumber(),
      receiptReversed: ledger.receiptReversed,
    },
    derived: {
      available: receipt.available.toNumber(),
      balanceDue: settlement.balanceDue.toNumber(),
    },
  }
}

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

  it("checks production computeSettlement + receiptBalanceFromTotals conformance against the verified spec", () => {
    const ledger: ProductionLedgerState = {
      invoiceTotal: new Prisma.Decimal(10000),
      receiptGross: new Prisma.Decimal(15000),
      status: "sent",
      amountPaid: new Prisma.Decimal(0),
      amountCredited: new Prisma.Decimal(0),
      receiptAllocated: new Prisma.Decimal(0),
      receiptRefunded: new Prisma.Decimal(0),
      receiptReversed: false,
    }

    const tracker = createConformanceTracker(QuitsSettlementFlow, {
      params: { invoiceTotal: 10000, receiptGross: 15000 },
      initialObserved: observeProductionState(ledger).snapshot,
    })

    // 1. Allocate 6000 from receipt -> invoice remains "sent", 9000 receipt available, 4000 balance due
    ledger.receiptAllocated = ledger.receiptAllocated.plus(6000)
    ledger.amountPaid = ledger.amountPaid.plus(6000)
    const afterAlloc = observeProductionState(ledger)
    ledger.status = afterAlloc.snapshot.status
    expect(afterAlloc.derived).toEqual({ available: 9000, balanceDue: 4000 })
    tracker.record("allocateReceipt", { args: { amount: 6000 }, observed: afterAlloc.snapshot })

    // Reversing a receipt with active allocations must be rejected by the verified spec
    tracker.expectRejected("reverseReceipt")

    // 2. Refund 3000 from unallocated receipt balance -> 6000 available
    ledger.receiptRefunded = ledger.receiptRefunded.plus(3000)
    const afterRefund = observeProductionState(ledger)
    ledger.status = afterRefund.snapshot.status
    expect(afterRefund.derived).toEqual({ available: 6000, balanceDue: 4000 })
    tracker.record("refundReceipt", { args: { amount: 3000 }, observed: afterRefund.snapshot })

    // 3. Issue credit note of 4000 -> payable drops to 6000, matching amountPaid, so status becomes "paid"
    ledger.amountCredited = ledger.amountCredited.plus(4000)
    const afterCredit = observeProductionState(ledger)
    ledger.status = afterCredit.snapshot.status
    expect(afterCredit.snapshot.status).toBe("paid")
    expect(afterCredit.derived).toEqual({ available: 6000, balanceDue: 0 })
    tracker.record("issueCreditNote", { args: { amount: 4000 }, observed: afterCredit.snapshot })

    expect(tracker.history()).toHaveLength(4)
  })

  it("checks clean receipt reversal conformance against the verified spec", () => {
    const ledger: ProductionLedgerState = {
      invoiceTotal: new Prisma.Decimal(5000),
      receiptGross: new Prisma.Decimal(5000),
      status: "sent",
      amountPaid: new Prisma.Decimal(0),
      amountCredited: new Prisma.Decimal(0),
      receiptAllocated: new Prisma.Decimal(0),
      receiptRefunded: new Prisma.Decimal(0),
      receiptReversed: false,
    }

    const tracker = createConformanceTracker(QuitsSettlementFlow, {
      params: { invoiceTotal: 5000, receiptGross: 5000 },
      initialObserved: observeProductionState(ledger).snapshot,
    })

    // Reverse untouched receipt, then settle via manual payment
    ledger.receiptReversed = true
    const afterReverse = observeProductionState(ledger)
    expect(afterReverse.derived.available).toBe(0)
    tracker.record("reverseReceipt", { observed: afterReverse.snapshot })
    tracker.expectRejected("allocateReceipt", { args: { amount: 1000 } })

    ledger.amountPaid = ledger.amountPaid.plus(5000)
    const afterManual = observeProductionState(ledger)
    ledger.status = afterManual.snapshot.status
    expect(afterManual.snapshot.status).toBe("paid")
    tracker.record("manualPayment", { args: { amount: 5000 }, observed: afterManual.snapshot })

    expect(tracker.state().s.status).toBe("paid")
  })

  it("verifies all AST source anchors against settlement, payment, and credit-note handlers", () => {
    const anchors = checkSourceAnchors([FLOW_FILE], { cwd: REPO_ROOT })
    expect(anchors.checked).toBe(6)
    expect(anchors.ok).toBe(true)
  })

  it("hydrates persisted ledger state and enforces non-throwing tryStep guards", () => {
    const hydrated = QuitsSettlementFlow.hydrate({
      p: { invoiceTotal: 10000, receiptGross: 12000 },
      s: {
        status: "sent",
        amountPaid: 4000,
        amountCredited: 0,
        receiptAllocated: 4000,
        receiptRefunded: 2000,
        receiptReversed: false,
      },
    })

    // Reversal is disallowed once allocations or refunds exist
    const reverseAttempt = QuitsSettlementFlow.tryStep(hydrated, "reverseReceipt")
    expect(reverseAttempt.ok).toBe(false)
    if (!reverseAttempt.ok) expect(reverseAttempt.reason).toBe("guard_rejected")

    // Over-allocating beyond remaining balanceDue (6000) is rejected cleanly
    const overAlloc = QuitsSettlementFlow.tryStep(hydrated, "allocateReceipt", {
      args: { amount: 6001 },
    })
    expect(overAlloc.ok).toBe(false)

    // Exact remaining allocation settles the invoice to "paid"
    const settled = QuitsSettlementFlow.tryStep(hydrated, "allocateReceipt", {
      args: { amount: 6000 },
    })
    expect(settled.ok).toBe(true)
    if (settled.ok) {
      expect(settled.next.s.status).toBe("paid")
      expect(settled.derived.balanceDue).toBe(0)
      expect(settled.derived.available).toBe(0)
    }
  })

  it("flags production state drift if status or ledger values diverge from the proven spec", () => {
    expect(() =>
      assertTraceConforms(QuitsSettlementFlow, {
        params: { invoiceTotal: 10000, receiptGross: 10000 },
        steps: [
          {
            action: "allocateReceipt",
            args: { amount: 10000 },
            // Simulated bug: production forgets to transition status to "paid"
            observed: { status: "sent", amountPaid: 10000, receiptAllocated: 10000 },
          },
        ],
      }),
    ).toThrow(ConformanceError)
  })
})
