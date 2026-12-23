import { sql } from "drizzle-orm";
import { pgTable, bigint, text, boolean, timestamp, uuid, pgEnum, check, uniqueIndex } from "drizzle-orm/pg-core";
import { v7 as uuidv7 } from "uuid";
import { createHash } from "node:crypto";

export const walletTypeEnum = pgEnum("walletType",["MONEY","EMONEY"])
export const ownerTypeEnum = pgEnum("ownerType",["USER","SYSTEM"])
export const currencyTypeEnum = pgEnum("currencyType",["IDR","JPY","USD"])
export const walletStatusEnum = pgEnum("walletStatus",["CREATED","ACTIVE","INACTIVE","SUSPENDED"])
export const entryTypeEnum = pgEnum("entryType",["DEBIT","CREDIT"])
export const transactionStatusEnum = pgEnum("transactionStatus",["CREATED","PENDING","REJECTED","CANCELED","EXPIRED","COMPLETED"])
export const transactionTypeEnum = pgEnum("transactionType",["WITHDRAWAL","TOPUP","TRANSFER"])
export const balanceBucketEnum = pgEnum("balance_bucket", ["AVAILABLE", "HELD"]);
export const legRoleEnum = pgEnum("leg_role", [
  "HOLD_LOCK",
  "HOLD_RELEASE",
  "PRINCIPAL",
  "FEE",
  "REFUND",
]);

export const wallets = pgTable("wallets", {
    id: uuid("id")
        .primaryKey()
        .$defaultFn(() => uuidv7()),
    balanceType: walletTypeEnum("wallet_type")
        .notNull(),
    userId: bigint("user_id",{mode:"bigint"}),
    status: walletStatusEnum("status")
        .default("CREATED")
        .notNull(),
    ownerType: ownerTypeEnum("owner_type"),
    availableBalance: bigint("available_balance", {mode:"bigint"})
        .notNull()
        .default(0n),
    heldBalance: bigint("held_balance", {mode:"bigint"})
        .notNull()
        .default(0n),
    currency: currencyTypeEnum("currency"),
    createdAt: timestamp("created_at")
        .defaultNow()
        .notNull(),
    updatedAt: timestamp("updated_at")
        .$onUpdateFn(() => new Date())
        .notNull()
},
(t) => [
    check("check_wallets_available_balance_nonneg",sql`${t.availableBalance} >= 0`),
    check("check_wallets_held_balance_nonneg",sql`${t.heldBalance} >= 0`),
    uniqueIndex("uq_wallets_user_type_currency").on(
        t.userId,
        t.balanceType,
        t.currency
    )
]
)

export type LedgerKeyInput = {
    transactionId: string;
    phase: "HOLD" | "CAPTURE" | "RELEASE" | "REFUND" | "FEE";
    walletId: string;
    entryType: "DEBIT" | "CREDIT";
}

// Why Keep id as the Primary Key
// Index size & join cost: A SHA-256 hex key (64 chars) or composite string is much larger than a 16-byte UUID or 8-byte BIGINT. Every foreign key, join, and B-tree index referencing it pays that tax.
// Future scope changes: Today you might think idempotency_key uniquely identifies a row forever. Later you might need per-tenant/per-currency scoping, partial/retry attempts, or key rotation—changing a primary key cascades across FKs and migrations; changing a unique index does not.
// Cleaner APIs & logs: Returning ledger_entry.id (or transaction.id) avoids leaking internal key-derivation formats (txId:phase:walletId:... or raw hashes) into URLs and support tickets.
// UUIDv7 locality: You already use uuidv7() for wallets.id, which gives time-ordered inserts with lower B-tree fragmentation than random UUIDv4.


// A journal/posting is one atomic accounting event (like "place a hold" or "capture a transfer with a fee"), and each row in ledgers is one leg of that posting. Adding journal_id, bucket (AVAILABLE or HELD), and leg_role (PRINCIPAL, FEE, ESCROW_HOLD, SETTLEMENT) lets you (1) verify every single posting balances to zero (SUM(DEBIT) = SUM(CREDIT)) and (2) reconstruct both available_balance and held_balance from ledgers alone.

// Concrete Example: 100,000 Transfer with a 5,000 Fee (Hold -> Capture)

// Suppose Alice (wallet_A) sends 100,000 to Bob (wallet_B), with a 5,000 platform fee going to wallet_FEE, using a wallet_hold flow first.

// Phase 1: HOLD (Journal J-1 — locks 105,000 on Alice's wallet)
// journal_id	leg_role	wallet_id	bucket	type	amount
// J-1	HOLD_LOCK	wallet_A	AVAILABLE	DEBIT	105,000
// J-1	HOLD_LOCK	wallet_A	HELD	CREDIT	105,000
// Zero-sum check for J-1: DEBIT 105,000 = CREDIT 105,000 (balanced).
// Why bucket matters here: Without bucket, both legs would just look like a debit and credit on wallet_A, so you couldn't prove money moved from AVAILABLE to HELD.
// Phase 2: CAPTURE (Journal J-2 — settles 100,000 to Bob + 5,000 fee to platform)
// journal_id	leg_role	wallet_id	bucket	type	amount
// J-2	HOLD_RELEASE	wallet_A	HELD	DEBIT	105,000
// J-2	PRINCIPAL	wallet_B	AVAILABLE	CREDIT	100,000
// J-2	FEE	wallet_FEE	AVAILABLE	CREDIT	5,000
// Zero-sum check for J-2: DEBIT 105,000 = CREDIT (100,000 + 5,000) (balanced).
// Why leg_role matters here: wallet_B and wallet_FEE both get CREDIT on AVAILABLE in the same CAPTURE phase. leg_role makes the split explicit without needing two separate transaction rows.

export const ledgers = pgTable(
  "ledgers",
  {
    id: uuid("id").primaryKey().$defaultFn(() => uuidv7()),
    journalId: uuid("journal_id").notNull(), // groups one balanced posting event
    transactionId: uuid("transaction_id").notNull(),
    walletId: uuid("wallet_id").notNull(),
    bucket: balanceBucketEnum("bucket").notNull(),
    legRole: legRoleEnum("leg_role").notNull(),
    type: entryTypeEnum("type").notNull(),
    amount: bigint("amount", { mode: "bigint" }).notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex("uq_ledgers_idempotency_key").on(t.idempotencyKey)],
);

export function buildLedgerIdempotencyKey(params: {
  journalId: string;
  walletId: string;
  bucket: "AVAILABLE" | "HELD";
  legRole: "HOLD_LOCK" | "HOLD_RELEASE" | "PRINCIPAL" | "FEE" | "REFUND";
  type: "DEBIT" | "CREDIT";
}): string {
  // Scoping to journalId also prevents collisions if a tx is ever re-posted under a new journal
  const payload = `${params.journalId}:${params.walletId}:${params.bucket}:${params.legRole}:${params.type}`;
  return createHash("sha256").update(payload).digest("hex");
}

export const transactions = pgTable("transactions",{
    id: uuid("id") 
        .$defaultFn(()=>uuidv7())
        .primaryKey(),
    type: transactionTypeEnum("type")
        .notNull(),
    idempotencyKey: text()
        .notNull(),
    senderWalletId: uuid(),
    receiverWalletId: uuid(),
    status: transactionStatusEnum("status")
        .notNull(),
    amount: bigint("amount",{mode:"bigint"})
        .notNull(),
    currency: currencyTypeEnum("currency")
        .notNull(),
    createdAt: timestamp("created_at")
        .notNull()
        .defaultNow(),
    terminalAt: timestamp("terminal_at")
},
(t)=>[
    uniqueIndex("uq_transactions_idempotency_key")
        .on(t.idempotencyKey),
    check(
      "check_transactions_no_self_transfer",
      sql`${t.senderWalletId} IS DISTINCT FROM ${t.receiverWalletId}`,
    ),
    check(
      "check_transactions_parties_by_type",
      sql`(
        (${t.type} = 'TRANSFER'   AND ${t.senderWalletId} IS NOT NULL AND ${t.receiverWalletId} IS NOT NULL AND ${t.senderWalletId} <> ${t.receiverWalletId})
        OR (${t.type} = 'TOPUP'      AND ${t.senderWalletId} IS NULL     AND ${t.receiverWalletId} IS NOT NULL)
        OR (${t.type} = 'WITHDRAWAL' AND ${t.senderWalletId} IS NOT NULL AND ${t.receiverWalletId} IS NULL)
      )`,
    ),
    check("check_transactions_amount_nonneg", sql`${t.amount} >= 0`)
]);

export const transactionHistories = pgTable("transaction_histories",{
    id: uuid("id")
        .primaryKey()
        .$defaultFn(()=>uuidv7()),
    transactionId: uuid("transaction_id")
        .notNull(),
    status: transactionStatusEnum("status")
        .notNull(),
    eventId: text("event_id")
        .notNull(),
    eventAt: timestamp("event_at")
        .defaultNow()
},
(t)=>[
    uniqueIndex("uq_transaction_histories_event_id")
        .on(
            t.eventId // instead of transaction_id + status, which prevent PENDING -> EXPIRED -> PENDING
        )
]);