-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateTable
CREATE TABLE "Follower" (
    "account" TEXT NOT NULL,
    "exchange" TEXT NOT NULL DEFAULT 'phoenix',
    "agentAddress" TEXT NOT NULL,
    "agentKeyEnc" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "sharePct" INTEGER NOT NULL DEFAULT 100,
    "maxDailyLossPct" INTEGER NOT NULL DEFAULT 20,
    "leverage" INTEGER NOT NULL DEFAULT 5,
    "leverageAckAt" TIMESTAMP(3),
    "entered" JSONB NOT NULL,
    "consentAt" TIMESTAMP(3),
    "consentVersion" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "lastNote" TEXT,
    "lastRunAt" TIMESTAMP(3),
    "lastError" TEXT,
    "lastErrorAt" TIMESTAMP(3),
    "phxState" JSONB NOT NULL,
    "startBalanceUsd" DOUBLE PRECISION,

    CONSTRAINT "Follower_pkey" PRIMARY KEY ("account")
);

-- CreateTable
CREATE TABLE "MarkOrder" (
    "id" SERIAL NOT NULL,
    "account" TEXT NOT NULL,
    "realId" TEXT NOT NULL,
    "callId" INTEGER NOT NULL,
    "localOid" INTEGER NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MarkOrder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UsedSignature" (
    "signature" TEXT NOT NULL,
    "untilMs" BIGINT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UsedSignature_pkey" PRIMARY KEY ("signature")
);

-- CreateTable
CREATE TABLE "OnboardingSlot" (
    "key" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OnboardingSlot_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "Call" (
    "id" SERIAL NOT NULL,
    "chatId" TEXT NOT NULL,
    "messageId" INTEGER NOT NULL,
    "symbol" TEXT NOT NULL,
    "side" TEXT NOT NULL,
    "entry" DOUBLE PRECISION NOT NULL,
    "stop" DOUBLE PRECISION NOT NULL,
    "tp1" DOUBLE PRECISION,
    "tp2" DOUBLE PRECISION,
    "tp3" DOUBLE PRECISION,
    "hitIdx" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'open',
    "openedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closedAt" TIMESTAMP(3),
    "closePx" DOUBLE PRECISION,
    "closeWhy" TEXT,
    "source" TEXT NOT NULL DEFAULT 'telegram',
    "pnlUsd" DOUBLE PRECISION,
    "raw" TEXT NOT NULL,

    CONSTRAINT "Call_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FollowerTrade" (
    "id" SERIAL NOT NULL,
    "account" TEXT NOT NULL,
    "callId" INTEGER NOT NULL,
    "symbol" TEXT NOT NULL,
    "side" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "size" DOUBLE PRECISION,
    "price" DOUBLE PRECISION,
    "pnlUsd" DOUBLE PRECISION,
    "note" TEXT,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FollowerTrade_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EquitySnapshot" (
    "id" SERIAL NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'phoenix',
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "equityUsd" DOUBLE PRECISION NOT NULL,
    "notional" DOUBLE PRECISION NOT NULL DEFAULT 0,

    CONSTRAINT "EquitySnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Subscription" (
    "id" SERIAL NOT NULL,
    "account" TEXT NOT NULL,
    "signature" TEXT NOT NULL,
    "amount" TEXT NOT NULL,
    "paidAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "until" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Subscription_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Swap" (
    "id" SERIAL NOT NULL,
    "account" TEXT NOT NULL,
    "inputMint" TEXT NOT NULL,
    "inAmount" TEXT NOT NULL,
    "outAmount" TEXT NOT NULL,
    "feeBps" INTEGER NOT NULL,
    "signature" TEXT,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Swap_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Follower_status_idx" ON "Follower"("status");

-- CreateIndex
CREATE UNIQUE INDEX "MarkOrder_account_realId_key" ON "MarkOrder"("account", "realId");

-- CreateIndex
CREATE INDEX "Call_status_idx" ON "Call"("status");

-- CreateIndex
CREATE UNIQUE INDEX "Call_chatId_messageId_key" ON "Call"("chatId", "messageId");

-- CreateIndex
CREATE INDEX "FollowerTrade_account_at_idx" ON "FollowerTrade"("account", "at");

-- CreateIndex
CREATE INDEX "EquitySnapshot_source_at_idx" ON "EquitySnapshot"("source", "at");

-- CreateIndex
CREATE UNIQUE INDEX "Subscription_signature_key" ON "Subscription"("signature");

-- CreateIndex
CREATE INDEX "Subscription_account_until_idx" ON "Subscription"("account", "until");

-- CreateIndex
CREATE UNIQUE INDEX "Swap_signature_key" ON "Swap"("signature");

-- AddForeignKey
ALTER TABLE "MarkOrder" ADD CONSTRAINT "MarkOrder_account_fkey" FOREIGN KEY ("account") REFERENCES "Follower"("account") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FollowerTrade" ADD CONSTRAINT "FollowerTrade_account_fkey" FOREIGN KEY ("account") REFERENCES "Follower"("account") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FollowerTrade" ADD CONSTRAINT "FollowerTrade_callId_fkey" FOREIGN KEY ("callId") REFERENCES "Call"("id") ON DELETE CASCADE ON UPDATE CASCADE;

