import { defineFlow } from "invar-ts"

/**
 * Formal invariant specification of Quits OSS settlement receipts, invoice
 * allocations, refunds, reversals, and credit notes
 * (apps/oss/src/domain/commands/settlements.ts + credit-notes.ts).
 *
 * Verified across all symbolic positive invoiceTotal and receiptGross values
 * and unbounded action sequences by `bun run verify:invariants`.
 */
export const QuitsSettlementFlow = defineFlow({
  name: "Quits · Settlement & Credit-Note Ledger",
  source: "apps/oss/src/domain/documents/settlement.ts#computeSettlement@sha256:d53a3bf63d10",
  states: ["sent", "paid", "credited"] as const,
  params: {
    invoiceTotal: { min: 1 },
    receiptGross: { min: 1 },
  },
  initial: () => ({
    status: "sent" as "sent" | "paid" | "credited",
    amountPaid: 0,
    amountCredited: 0,
    receiptAllocated: 0,
    receiptRefunded: 0,
    receiptReversed: false as boolean,
  }),
  derived: {
    available: ({ s, p }) =>
      s.receiptReversed ? 0 : p.receiptGross - s.receiptAllocated - s.receiptRefunded,
    payableTotal: ({ s, p }) => Math.max(p.invoiceTotal - s.amountCredited, 0),
    balanceDue: ({ s, p }) =>
      Math.max(Math.max(p.invoiceTotal - s.amountCredited, 0) - s.amountPaid, 0),
  },
  invariants: {
    receiptConservation: ({ s, p }) => s.receiptAllocated + s.receiptRefunded <= p.receiptGross,
    availableNeverNegative: ({ d }) => d.available >= 0,
    reversedReceiptEmpty: ({ s }) =>
      !s.receiptReversed || (s.receiptAllocated === 0 && s.receiptRefunded === 0),
    creditWithinInvoiceTotal: ({ s, p }) => s.amountCredited <= p.invoiceTotal,
    receiptAllocatedSubsetOfPaid: ({ s }) => s.receiptAllocated <= s.amountPaid,
    nonNegativeLedger: ({ s }) =>
      s.amountPaid >= 0 &&
      s.amountCredited >= 0 &&
      s.receiptAllocated >= 0 &&
      s.receiptRefunded >= 0,
  },
  transitions: (t) => ({
    allocateReceipt: t.on({
      from: ["sent", "paid"],
      source: "apps/oss/src/domain/commands/settlements.ts#allocateReceipt@sha256:2ac925eaa783",
      args: { amount: "int" },
      guard: ({ s, d, args }) =>
        !s.receiptReversed &&
        args.amount > 0 &&
        args.amount <= d.available &&
        args.amount <= d.balanceDue,
      apply: ({ s, d, args }) => {
        const nextPaid = s.amountPaid + args.amount
        return {
          ...s,
          receiptAllocated: s.receiptAllocated + args.amount,
          amountPaid: nextPaid,
          status: d.payableTotal > 0 && nextPaid >= d.payableTotal ? "paid" : s.status,
        }
      },
    }),

    refundReceipt: t.on({
      from: ["sent", "paid", "credited"],
      source: "apps/oss/src/domain/commands/settlements.ts#changeReceipt@sha256:fdad50e04402",
      args: { amount: "int" },
      guard: ({ s, d, args }) =>
        !s.receiptReversed && args.amount > 0 && args.amount <= d.available,
      apply: ({ s, args }) => ({
        ...s,
        receiptRefunded: s.receiptRefunded + args.amount,
      }),
    }),

    reverseReceipt: t.on({
      from: ["sent", "paid", "credited"],
      source: "apps/oss/src/domain/commands/settlements.ts#changeReceipt@sha256:fdad50e04402",
      guard: ({ s }) => !s.receiptReversed && s.receiptAllocated === 0 && s.receiptRefunded === 0,
      apply: ({ s }) => ({
        ...s,
        receiptReversed: true,
      }),
    }),

    manualPayment: t.on({
      from: ["sent", "paid"],
      source: "apps/oss/src/domain/commands/payments.ts#recordPayment@sha256:9f08d9d329fc",
      args: { amount: "int" },
      guard: ({ d, args }) => args.amount > 0 && args.amount <= d.balanceDue,
      apply: ({ s, d, args }) => {
        const nextPaid = s.amountPaid + args.amount
        return {
          ...s,
          amountPaid: nextPaid,
          status: d.payableTotal > 0 && nextPaid >= d.payableTotal ? "paid" : s.status,
        }
      },
    }),

    issueCreditNote: t.on({
      from: ["sent", "paid"],
      source: "apps/oss/src/domain/commands/credit-notes.ts#issueCreditNote@sha256:4761e33c0cdd",
      args: { amount: "int" },
      guard: ({ s, p, args }) =>
        args.amount > 0 && s.amountCredited + args.amount <= p.invoiceTotal,
      apply: ({ s, p, args }) => {
        const nextCredited = s.amountCredited + args.amount
        const nextPayable = Math.max(p.invoiceTotal - nextCredited, 0)
        return {
          ...s,
          amountCredited: nextCredited,
          status: nextPayable === 0 ? "credited" : s.amountPaid >= nextPayable ? "paid" : "sent",
        }
      },
    }),
  }),
})
