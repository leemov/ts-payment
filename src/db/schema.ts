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

export const wallets = pgTable("wallets", {
    id: uuid("id")
        .primaryKey()
        .$defaultFn(() => uuidv7()),
    balanceType: walletTypeEnum("wallet_type")
        .notNull(),
    userId: bigint("user_id",{mode:"bigint"}),
    ownerType: ownerTypeEnum("owner_type"),
    availableBalance: bigint("available_balance", {mode:"bigint"}),
    heldBalance: bigint("held_balance", {mode:"bigint"}),
    currency: currencyTypeEnum("currency"),
    createdAt: timestamp("created_at")
        .defaultNow()
        .notNull(),
    updatedAt: timestamp("updated_at")
        .$onUpdateFn(() => new Date())
        .notNull()
},
(t) => [
    check("check_available_balance_nonneg",sql`${t.availableBalance} >= 0`),
    check("check_held_balance_nonneg",sql`${t.heldBalance} >= 0`),
    uniqueIndex("uq_user_wallet_type_currency").on(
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

export function buildLedgerIdempotencyKey(input:LedgerKeyInput):string {
    return createHash("SHA256")
        .update(`${input.transactionId}:${input.phase}:${input.walletId}:${input.entryType}`)
        .digest("hex");
}

// Why Keep id as the Primary Key
// Index size & join cost: A SHA-256 hex key (64 chars) or composite string is much larger than a 16-byte UUID or 8-byte BIGINT. Every foreign key, join, and B-tree index referencing it pays that tax.
// Future scope changes: Today you might think idempotency_key uniquely identifies a row forever. Later you might need per-tenant/per-currency scoping, partial/retry attempts, or key rotation—changing a primary key cascades across FKs and migrations; changing a unique index does not.
// Cleaner APIs & logs: Returning ledger_entry.id (or transaction.id) avoids leaking internal key-derivation formats (txId:phase:walletId:... or raw hashes) into URLs and support tickets.
// UUIDv7 locality: You already use uuidv7() for wallets.id, which gives time-ordered inserts with lower B-tree fragmentation than random UUIDv4.

export const ledgers = pgTable("ledgers",{
    id: uuid("id")
        .primaryKey()
        .$defaultFn(()=>uuidv7()),
    idempotencyKey: text("idempotency_key")
        .notNull(),
    transactionId: text("transaction_id")
        .notNull(),
    walletId: text("wallet_id")
        .notNull(),
    type: entryTypeEnum("type"),
    amount: bigint("amount",{mode:"bigint"})
        .notNull(),
    currency: currencyTypeEnum("currency")
        .notNull(),
    createdAt: timestamp("created_at")
        .defaultNow()
},
(t) => [
    check("check_amount_nonneg", sql`${t.amount} >= 0`),
    uniqueIndex("uq_idempotency_key").on(
        t.idempotencyKey
    )
])

export const transactions = pgTable("transactions",{
    id: uuid("id") 
        .$defaultFn(()=>uuidv7())
        .primaryKey(),
    type: transactionTypeEnum("type")
        .notNull(),
    idempotencyKey: text()
        .notNull(),
    senderWalletId: text(),
    receiverWalletId: text(),
    status: transactionStatusEnum("status")
        .notNull(),
    amount: bigint("amount",{mode:"bigint"})
        .notNull(),
    createdAt: timestamp("created_at"),
    terminalAt: timestamp("terminal_at")
},
(t)=>[
    uniqueIndex("uq_idempotency_key")
        .on(t.idempotencyKey),
    check(
      "check_tx_no_self_transfer",
      sql`${t.senderWalletId} IS DISTINCT FROM ${t.receiverWalletId}`,
    ),
    check(
      "check_tx_parties_by_type",
      sql`(
        (${t.type} = 'TRANSFER'   AND ${t.senderWalletId} IS NOT NULL AND ${t.receiverWalletId} IS NOT NULL AND ${t.senderWalletId} <> ${t.receiverWalletId})
        OR (${t.type} = 'TOPUP'      AND ${t.senderWalletId} IS NULL     AND ${t.receiverWalletId} IS NOT NULL)
        OR (${t.type} = 'WITHDRAWAL' AND ${t.senderWalletId} IS NOT NULL AND ${t.receiverWalletId} IS NULL)
      )`,
    ),
    check("check_amount_nonneg", sql`${t.amount} >= 0`)
]);

export const transactionHistories = pgTable("transaction_histories",{
    id: uuid("id")
        .primaryKey()
        .$defaultFn(()=>uuidv7()),
    transactionId: text("transaction_id")
        .notNull(),
    status: transactionStatusEnum("status")
        .notNull(),
    eventAt: timestamp("event_at")
        .defaultNow()
},
(t)=>[
    uniqueIndex("uq_transaction_id_status")
        .on(
            t.transactionId,
            t.status
        )
]);


