#!/usr/bin/env -S deno run -A
/**
 * Analyse des données semi-prod et simulation contrefactuelle du "Slippage maximum toléré"
 * (`maxSlippagePercent`) sur les journées du 30 novembre et du 1er décembre 2026 (Europe/Paris).
 *
 * Usage :
 *   deno run -A scripts/analyze-slippage-semiprod.ts
 *   deno run -A scripts/analyze-slippage-semiprod.ts --thresholds=2,3,4,5,6,7.5,10,15,25,inf
 */

import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
    computeBotBudgetBreakdown,
    DEFAULT_RISK_CONFIG,
    type RiskConfig,
    simulateOrderDecision,
    type TargetTrader,
} from "@lotso-trading/shared";
import { parseEnvFile } from "./lib/hetzner-ssh.ts";

export const TZ_PARIS = "Europe/Paris";
export const T_NOV30_START = new Date("2026-11-30T00:00:00+01:00").getTime();
export const T_DEC01_START = new Date("2026-12-01T00:00:00+01:00").getTime();
export const T_DEC02_START = new Date("2026-12-02T00:00:00+01:00").getTime();

export const DEFAULT_THRESHOLDS: readonly number[] = [2, 3, 4, 5, 6, 7.5, 10, 15, 25, Infinity];

const LOCAL_MONGO_CONTAINER = "polymarket-mongodb";
const CLOB_API_URL = "https://clob.polymarket.com";
const GAMMA_API_URL = "https://gamma-api.polymarket.com";
const SLIPPAGE_REASON_REGEX =
    /SLIPPAGE_(?:VENTE_)?EXCESSIF\s*\(\s*Slippage:\s*([+-]?[\d.]+)%\s*>\s*Max:\s*([+-]?[\d.]+)%/i;

export interface RawConfigDoc {
    readonly sizingMode?: RiskConfig["sizingMode"];
    readonly balancePercentPerTrade?: number;
    readonly fixedTradeAmountUsdc?: number;
    readonly whaleProportionPercent?: number;
    readonly maxSlippagePercent?: number;
    readonly rejectWhenOrderbookUnavailable?: boolean;
    readonly maxCapPerTradeUsdc?: number;
    readonly maxExposurePerMarketUsdc?: number;
    readonly maxExposurePerTargetUsdc?: number;
    readonly minCashReserveUsdc?: number;
    readonly minTradeSizeUsdc?: number;
    readonly minTradeBehavior?: RiskConfig["minTradeBehavior"];
    readonly minWhaleTradeUsdc?: number;
    readonly buyCooldownSeconds?: number;
    readonly maxOpenPositions?: number;
    readonly maxDailyLossUsdc?: number;
    readonly allowMarketAccumulation?: boolean;
    readonly minPrice?: number;
    readonly maxPrice?: number;
    readonly copySellOrders?: boolean;
    readonly sellExitStrategy?: RiskConfig["sellExitStrategy"];
    readonly sellExitPercent?: number;
    readonly autoRedeemEnabled?: boolean;
    readonly dryRun?: boolean;
    readonly simulatedBalanceUsdc?: number;
    readonly maxAllocatedCapitalUsdc?: number;
    readonly profitReinvestmentPercent?: number;
    readonly isBotRunning?: boolean;
    readonly peakRealizedPnlUsdc?: number;
}

export interface RawTargetDoc {
    readonly address: string;
    readonly alias: string;
    readonly enabled?: boolean;
    readonly weightMultiplier?: number;
    readonly maxUsdcPerTrade?: number;
    readonly sizingModeOverride?: TargetTrader["sizingModeOverride"];
    readonly fixedAmountUsdc?: number;
    readonly maxExposureUsdc?: number;
    readonly minWhaleTradeUsdc?: number;
    readonly copySellOrders?: boolean;
    readonly minPrice?: number;
    readonly maxPrice?: number;
}

export interface RawPositionDoc {
    readonly positionId: string;
    readonly conditionId: string;
    readonly assetAddress: string;
    readonly marketSlug: string;
    readonly marketQuestion: string;
    readonly outcomeLabel: string;
    readonly status: "OPEN" | "CLOSED";
    readonly closeReason?:
        | "RESOLVED_WIN"
        | "RESOLVED_LOSS"
        | "RESOLVED_CANCELLED"
        | "WHALE_SELL"
        | "MANUAL";
    readonly settledPayoutUsdc?: number;
    readonly realizedPnlUsdc?: number;
    readonly totalShares: number;
    readonly avgEntryPrice: number;
    readonly totalInvestedUsdc: number;
    readonly currentMarketPrice?: number;
    readonly targetAddress: string;
    readonly openedAt: number;
    readonly closedAt?: number;
    readonly updatedAt: number;
}

export interface RawTradeDoc {
    readonly tradeId: string;
    readonly detectedTradeId: string;
    readonly targetAddress: string;
    readonly conditionId: string;
    readonly assetAddress?: string;
    readonly marketSlug?: string;
    readonly marketQuestion?: string;
    readonly outcomeLabel?: string;
    readonly side: "BUY" | "SELL";
    readonly targetPrice: number;
    readonly executedPrice: number;
    readonly slippagePercent: number;
    readonly shares: number;
    readonly costUsdc: number;
    readonly status: "DETECTED" | "VALIDATED" | "REJECTED" | "EXECUTING" | "FILLED" | "FAILED";
    readonly rejectionReason?: string;
    readonly isDryRun: boolean;
    readonly executedAt: number;
}

export type MarketResolutionStatus =
    "RESOLVED_WIN" | "RESOLVED_LOSS" | "RESOLVED_CANCELLED" | "OPEN" | "UNKNOWN";

export interface MarketResolutionInfo {
    readonly key: string;
    readonly conditionId: string;
    readonly assetAddress: string;
    readonly outcomeLabel: string;
    readonly status: MarketResolutionStatus;
    readonly payoutPricePerShare: number;
    readonly currentMarketPrice: number | null;
    readonly resolvedAt: number | null;
    readonly source: "DB_POSITION" | "CLOB_GAMMA" | "UNKNOWN";
    readonly winningOutcome?: string;
}

export interface ParsedSlippageRejection {
    readonly observedSlippagePct: number;
    readonly configuredMaxPct: number;
}

export interface ReconstructedPriceInfo {
    readonly marketPrice: number;
    readonly simExecutedPrice: number;
    readonly marketSlippagePct: number;
}

export interface MarginalSlippageItem {
    readonly trade: RawTradeDoc;
    readonly targetAlias: string;
    readonly dayKey: "2026-11-30" | "2026-12-01";
    readonly observedSlippagePct: number;
    readonly historicalMaxPct: number;
    readonly marketPrice: number;
    readonly simExecutedPrice: number;
    readonly usableCashAtT: number;
    readonly acceptedBySizing: boolean;
    readonly secondaryBlockReason?: string;
    readonly orderUsdc: number;
    readonly simShares: number;
    readonly simCostUsdc: number;
    readonly resolution: MarketResolutionInfo;
    readonly realizedPnlUsdc: number;
    readonly latentPnlUsdc: number;
    readonly totalPnlUsdc: number;
    readonly hasSubsequentWhaleSell: boolean;
}

export interface DaySummaryMetrics {
    readonly tradesFilled: number;
    readonly newlyAddedTrades: number;
    readonly evictedOrBlockedTrades: number;
    readonly investedUsdc: number;
    readonly resolvedCount: number;
    readonly winsCount: number;
    readonly lossesCount: number;
    readonly cancelledCount: number;
    readonly openCount: number;
    readonly realizedPnlUsdc: number;
    readonly latentPnlUsdc: number;
    readonly totalPnlUsdc: number;
}

export interface CloseDaySummaryMetrics {
    readonly closedCount: number;
    readonly winsCount: number;
    readonly lossesCount: number;
    readonly cancelledCount: number;
    readonly whaleSellCount: number;
    readonly realizedPnlUsdc: number;
}

export interface ThresholdSimulationResult {
    readonly thresholdPct: number;
    readonly label: string;
    readonly calibrationMismatches: number;
    readonly entryByDay: Record<"2026-11-30" | "2026-12-01", DaySummaryMetrics>;
    readonly closeByDay: Record<"2026-11-30" | "2026-12-01", CloseDaySummaryMetrics>;
    readonly totalTwoDaysEntry: DaySummaryMetrics;
    readonly totalTwoDaysClose: CloseDaySummaryMetrics;
    readonly endOfPeriodUsableCash: number;
    readonly endOfPeriodRealizedPnl: number;
    readonly endOfPeriodPeakPnl: number;
}

export interface MarginalThresholdSummary {
    readonly thresholdPct: number;
    readonly label: string;
    readonly byDay: Record<
        "2026-11-30" | "2026-12-01",
        {
            readonly eligibleSlippageTrades: number;
            readonly sizingAcceptedTrades: number;
            readonly sizingBlockedTrades: number;
            readonly totalStakeUsdc: number;
            readonly resolvedCount: number;
            readonly winsCount: number;
            readonly lossesCount: number;
            readonly openCount: number;
            readonly missedGainsUsdc: number;
            readonly avoidedLossesUsdc: number;
            readonly netRealizedDeltaUsdc: number;
            readonly netLatentDeltaUsdc: number;
            readonly netTotalDeltaUsdc: number;
        }
    >;
}

export function round2(n: number): number {
    return Math.round(n * 100) / 100;
}

export function normalizePosKey(conditionId: string, assetAddress?: string): string {
    const asset = (assetAddress || conditionId).trim().toLowerCase();
    return `${conditionId.trim().toLowerCase()}::${asset}`;
}

export function formatParisDay(tsMs: number): string {
    return new Intl.DateTimeFormat("en-CA", {
        timeZone: TZ_PARIS,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).format(new Date(tsMs));
}

export function formatParisDateTime(tsMs: number): string {
    return new Intl.DateTimeFormat("fr-FR", {
        timeZone: TZ_PARIS,
        day: "2-digit",
        month: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
    }).format(new Date(tsMs));
}

export function parseSlippageRejectionReason(reason?: string): ParsedSlippageRejection | null {
    if (!reason) return null;
    const match = SLIPPAGE_REASON_REGEX.exec(reason);
    if (!match) return null;
    const observed = Number(match[1]);
    const maxAllowed = Number(match[2]);
    if (!Number.isFinite(observed) || !Number.isFinite(maxAllowed)) return null;
    return {
        observedSlippagePct: observed,
        configuredMaxPct: maxAllowed,
    };
}

export function reconstructPriceFromRejection(
    targetPrice: number,
    observedSlippagePct: number
): ReconstructedPriceInfo {
    const marketPrice = Math.min(
        0.999,
        Math.max(0.001, targetPrice * (1 + observedSlippagePct / 100))
    );
    const simExecutedPrice = Math.min(0.99, marketPrice * 1.002);
    const marketSlippagePct =
        targetPrice > 0 ? ((marketPrice - targetPrice) / targetPrice) * 100 : 0;
    return {
        marketPrice,
        simExecutedPrice,
        marketSlippagePct,
    };
}

export function reconstructMarketPriceFromFilledBuy(
    targetPrice: number,
    executedPrice: number
): ReconstructedPriceInfo {
    const marketPrice = executedPrice >= 0.989999 ? executedPrice : executedPrice / 1.002;
    const marketSlippagePct =
        targetPrice > 0 ? ((marketPrice - targetPrice) / targetPrice) * 100 : 0;
    return {
        marketPrice,
        simExecutedPrice: executedPrice,
        marketSlippagePct,
    };
}

export function normalizeRiskConfig(raw: RawConfigDoc | null): RiskConfig {
    return {
        ...DEFAULT_RISK_CONFIG,
        sizingMode: raw?.sizingMode ?? "PERCENT_BALANCE",
        balancePercentPerTrade: Number(raw?.balancePercentPerTrade ?? 0.1),
        fixedTradeAmountUsdc: Number(raw?.fixedTradeAmountUsdc ?? 10.0),
        whaleProportionPercent: Number(raw?.whaleProportionPercent ?? 10.0),
        maxSlippagePercent: Number(raw?.maxSlippagePercent ?? 3.0),
        rejectWhenOrderbookUnavailable: Boolean(raw?.rejectWhenOrderbookUnavailable ?? false),
        maxCapPerTradeUsdc: Number(raw?.maxCapPerTradeUsdc ?? 50.0),
        maxExposurePerMarketUsdc: Number(raw?.maxExposurePerMarketUsdc ?? 150.0),
        maxExposurePerTargetUsdc: Number(raw?.maxExposurePerTargetUsdc ?? 300.0),
        minCashReserveUsdc: Number(raw?.minCashReserveUsdc ?? 1.0),
        minTradeSizeUsdc: Number(raw?.minTradeSizeUsdc ?? 2.0),
        minTradeBehavior: raw?.minTradeBehavior ?? "CLAMP_TO_MIN",
        minWhaleTradeUsdc: Number(raw?.minWhaleTradeUsdc ?? 0),
        buyCooldownSeconds: Number(raw?.buyCooldownSeconds ?? 60),
        maxOpenPositions: Number(raw?.maxOpenPositions ?? 0),
        maxDailyLossUsdc: Number(raw?.maxDailyLossUsdc ?? 0),
        allowMarketAccumulation: raw?.allowMarketAccumulation ?? true,
        minPrice: Number(raw?.minPrice ?? 0.05),
        maxPrice: Number(raw?.maxPrice ?? 0.9),
        copySellOrders: raw?.copySellOrders ?? true,
        sellExitStrategy: raw?.sellExitStrategy ?? "FULL_EXIT",
        sellExitPercent: Number(raw?.sellExitPercent ?? 100),
        autoRedeemEnabled: raw?.autoRedeemEnabled ?? true,
        dryRun: raw?.dryRun ?? true,
        simulatedBalanceUsdc: Number(raw?.simulatedBalanceUsdc ?? 150.0),
        maxAllocatedCapitalUsdc: Number(raw?.maxAllocatedCapitalUsdc ?? 250.0),
        profitReinvestmentPercent: Number(raw?.profitReinvestmentPercent ?? 50.0),
        isBotRunning: raw?.isBotRunning ?? true,
        isBotOnline: true,
    };
}

export function buildTargetMap(targets: readonly RawTargetDoc[]): Map<string, TargetTrader> {
    const map = new Map<string, TargetTrader>();
    for (const t of targets) {
        map.set(t.address.toLowerCase(), {
            id: t.address.toLowerCase(),
            address: t.address.toLowerCase(),
            alias: t.alias,
            enabled: t.enabled ?? true,
            weightMultiplier: Number(t.weightMultiplier ?? 1.0),
            maxUsdcPerTrade: t.maxUsdcPerTrade,
            sizingModeOverride: t.sizingModeOverride,
            fixedAmountUsdc: t.fixedAmountUsdc,
            maxExposureUsdc: t.maxExposureUsdc,
            minWhaleTradeUsdc: t.minWhaleTradeUsdc,
            copySellOrders: t.copySellOrders,
            minPrice: t.minPrice,
            maxPrice: t.maxPrice,
            stats: {
                totalCopiedTrades: 0,
                totalCopiedVolumeUsdc: 0,
                realizedPnlUsdc: 0,
                winRatePercent: 0,
            },
            createdAt: 0,
            updatedAt: 0,
        });
    }
    return map;
}

export interface LedgerPositionState {
    readonly posKey: string;
    readonly conditionId: string;
    readonly assetAddress: string;
    readonly targetAddress: string;
    readonly outcomeLabel: string;
    readonly marketQuestion: string;
    totalShares: number;
    totalInvestedUsdc: number;
    openedAt: number;
    openedInDay: "BEFORE" | "2026-11-30" | "2026-12-01" | "AFTER";
    containsNewlyAddedSlippage: boolean;
    entryTradesCount: number;
    newlyAddedTradesCount: number;
}

export function classifyDayBucket(tsMs: number): "BEFORE" | "2026-11-30" | "2026-12-01" | "AFTER" {
    if (tsMs < T_NOV30_START) return "BEFORE";
    if (tsMs < T_DEC01_START) return "2026-11-30";
    if (tsMs < T_DEC02_START) return "2026-12-01";
    return "AFTER";
}

/**
 * Reconstruit l'état exact du portefeuille au début du 30 novembre (00:00:00+01:00).
 */
export function buildInitialStateAtT0(params: {
    readonly positions: readonly RawPositionDoc[];
    readonly tradesFromT0: readonly RawTradeDoc[];
    readonly config: RiskConfig;
    readonly storedPeakRealizedPnl: number;
}): {
    readonly initialRealizedPnl: number;
    readonly initialPeakRealizedPnl: number;
    readonly openPositions: Map<string, LedgerPositionState>;
} {
    let initialRealizedPnl = 0;
    const openPositions = new Map<string, LedgerPositionState>();

    const filledBuysFromT0ByPos = new Map<string, RawTradeDoc[]>();

    for (const tr of params.tradesFromT0) {
        if (tr.status !== "FILLED" || tr.side !== "BUY") continue;
        const key = normalizePosKey(tr.conditionId, tr.assetAddress);
        const arr = filledBuysFromT0ByPos.get(key) ?? [];
        arr.push(tr);
        filledBuysFromT0ByPos.set(key, arr);
    }

    for (const pos of params.positions) {
        const closeTs = pos.closedAt ?? pos.updatedAt;
        if (pos.status === "CLOSED" && closeTs < T_NOV30_START) {
            initialRealizedPnl += Number(pos.realizedPnlUsdc || 0);
            continue;
        }

        if (pos.openedAt < T_NOV30_START) {
            const key = normalizePosKey(pos.conditionId, pos.assetAddress);
            let sharesAtT0 = Number(pos.totalShares);
            let investedAtT0 = Number(pos.totalInvestedUsdc);

            const laterBuys = (filledBuysFromT0ByPos.get(key) ?? []).filter(
                (t) =>
                    t.executedAt >= T_NOV30_START &&
                    (pos.status === "OPEN" || t.executedAt <= closeTs)
            );
            for (const buy of laterBuys) {
                sharesAtT0 = Math.max(0, sharesAtT0 - Number(buy.shares));
                investedAtT0 = Math.max(0, round2(investedAtT0 - Number(buy.costUsdc)));
            }

            if (sharesAtT0 > 0.0001 || investedAtT0 > 0.001) {
                openPositions.set(key, {
                    posKey: key,
                    conditionId: pos.conditionId,
                    assetAddress: pos.assetAddress.toLowerCase(),
                    targetAddress: pos.targetAddress.toLowerCase(),
                    outcomeLabel: pos.outcomeLabel || "Yes",
                    marketQuestion: pos.marketQuestion || "",
                    totalShares: Number(sharesAtT0.toFixed(4)),
                    totalInvestedUsdc: round2(investedAtT0),
                    openedAt: pos.openedAt,
                    openedInDay: "BEFORE",
                    containsNewlyAddedSlippage: false,
                    entryTradesCount: 1,
                    newlyAddedTradesCount: 0,
                });
            }
        }
    }

    return {
        initialRealizedPnl,
        initialPeakRealizedPnl: Math.max(0, params.storedPeakRealizedPnl, initialRealizedPnl),
        openPositions,
    };
}

export function computeUsableCash(params: {
    readonly config: RiskConfig;
    readonly openPositions: Map<string, LedgerPositionState>;
    readonly realizedPnlUsdc: number;
    readonly peakRealizedPnlUsdc: number;
}): number {
    let totalInvested = 0;
    for (const pos of params.openPositions.values()) {
        totalInvested += pos.totalInvestedUsdc;
    }
    const initialCapital = params.config.simulatedBalanceUsdc ?? 150;
    const rawAvailableCash = Math.max(0, initialCapital - totalInvested + params.realizedPnlUsdc);
    const breakdown = computeBotBudgetBreakdown({
        dryRun: params.config.dryRun,
        initialCapitalUsdc: initialCapital,
        maxAllocatedCapitalUsdc: params.config.maxAllocatedCapitalUsdc ?? 0,
        profitReinvestmentPercent: params.config.profitReinvestmentPercent ?? 50,
        realizedPnlUsdc: params.realizedPnlUsdc,
        peakRealizedPnlUsdc: params.peakRealizedPnlUsdc,
        totalInvestedUsdc: totalInvested,
        availableCashUsdc: rawAvailableCash,
    });
    return breakdown.botUsableCashUsdc;
}

export function buildReplayDecisionInput(params: {
    readonly config: RiskConfig;
    readonly target?: TargetTrader;
    readonly openPositions: Map<string, LedgerPositionState>;
    readonly usableCashUsdc: number;
    readonly conditionId: string;
    readonly targetAddress: string;
    readonly targetPrice: number;
    readonly secondsSinceLastMarketBuy: number | null;
}): Parameters<typeof simulateOrderDecision>[0] {
    let currentMarketExposure = 0;
    let currentTargetExposure = 0;
    let hasExistingPositionOnMarket = false;
    let openCount = 0;
    const targetLower = params.targetAddress.toLowerCase();

    for (const pos of params.openPositions.values()) {
        if (pos.totalShares <= 0) continue;
        openCount++;
        if (pos.conditionId === params.conditionId) {
            currentMarketExposure += pos.totalInvestedUsdc;
            hasExistingPositionOnMarket = true;
        }
        if (pos.targetAddress === targetLower) {
            currentTargetExposure += pos.totalInvestedUsdc;
        }
    }

    return {
        config: params.config,
        target: params.target,
        effectiveBalanceUsdc: params.usableCashUsdc,
        whaleTradeUsdc: 100,
        marketPrice: params.targetPrice,
        currentMarketExposureUsdc: currentMarketExposure,
        currentTargetExposureUsdc: currentTargetExposure,
        openPositionsCount: openCount,
        hasExistingPositionOnMarket,
        dailyRealizedPnlUsdc: 0,
        secondsSinceLastMarketBuy: params.secondsSinceLastMarketBuy,
    };
}

function emptyDayStat() {
    return {
        tradesFilled: 0,
        newlyAddedTrades: 0,
        evictedOrBlockedTrades: 0,
        investedUsdc: 0,
        resolvedCount: 0,
        winsCount: 0,
        lossesCount: 0,
        cancelledCount: 0,
        realizedPnlUsdc: 0,
    };
}

function emptyCloseDayStat() {
    return {
        closedCount: 0,
        winsCount: 0,
        lossesCount: 0,
        cancelledCount: 0,
        whaleSellCount: 0,
        realizedPnlUsdc: 0,
    };
}

export interface SimulationTimelineData {
    readonly config: RiskConfig;
    readonly storedPeakRealizedPnl: number;
    readonly targets: Map<string, TargetTrader>;
    readonly positions: readonly RawPositionDoc[];
    readonly tradesFromNov29Before: readonly RawTradeDoc[];
    readonly tradesFromT0: readonly RawTradeDoc[];
    readonly resolutions: Map<string, MarketResolutionInfo>;
}

/**
 * Calcule l'impact marginal direct (trade par trade) sur les rejets SLIPPAGE_EXCESSIF
 * du 30 novembre et du 1er décembre, en reconstituant la trésorerie réelle au moment t.
 */
export function computeMarginalSlippageImpact(
    data: SimulationTimelineData
): readonly MarginalSlippageItem[] {
    const initial = buildInitialStateAtT0({
        positions: data.positions,
        tradesFromT0: data.tradesFromT0,
        config: data.config,
        storedPeakRealizedPnl: data.storedPeakRealizedPnl,
    });

    const openPositions = initial.openPositions;
    let realizedPnl = initial.initialRealizedPnl;
    let peakPnl = initial.initialPeakRealizedPnl;

    const lastBuyByCond = new Map<string, number>();
    for (const tr of data.tradesFromNov29Before) {
        if (tr.status === "FILLED" && tr.side === "BUY") {
            const prev = lastBuyByCond.get(tr.conditionId) ?? 0;
            if (tr.executedAt > prev) lastBuyByCond.set(tr.conditionId, tr.executedAt);
        }
    }

    type Evt =
        | { readonly kind: "CLOSE"; readonly ts: number; readonly pos: RawPositionDoc }
        | { readonly kind: "TRADE"; readonly ts: number; readonly trade: RawTradeDoc };

    const events: Evt[] = [];
    for (const pos of data.positions) {
        if (pos.status === "CLOSED") {
            const ts = pos.closedAt ?? pos.updatedAt;
            if (ts >= T_NOV30_START && pos.closeReason !== "WHALE_SELL") {
                events.push({ kind: "CLOSE", ts, pos });
            }
        }
    }

    const whaleSellTimestampsByCond = new Map<string, number[]>();
    for (const tr of data.tradesFromT0) {
        if (tr.status === "FILLED" && tr.side === "SELL") {
            const arr = whaleSellTimestampsByCond.get(tr.conditionId) ?? [];
            arr.push(tr.executedAt);
            whaleSellTimestampsByCond.set(tr.conditionId, arr);
        }
        if (tr.status === "FILLED" || parseSlippageRejectionReason(tr.rejectionReason)) {
            events.push({ kind: "TRADE", ts: tr.executedAt, trade: tr });
        }
    }

    events.sort((a, b) => {
        if (a.ts !== b.ts) return a.ts - b.ts;
        if (a.kind === b.kind) return 0;
        return a.kind === "CLOSE" ? -1 : 1;
    });

    const items: MarginalSlippageItem[] = [];
    const lastAcceptedSlippageAtByCond = new Map<string, number>();

    for (const evt of events) {
        if (evt.kind === "CLOSE") {
            const key = normalizePosKey(evt.pos.conditionId, evt.pos.assetAddress);
            openPositions.delete(key);
            realizedPnl += Number(evt.pos.realizedPnlUsdc || 0);
            if (realizedPnl > peakPnl) peakPnl = realizedPnl;
            continue;
        }

        const tr = evt.trade;
        const posKey = normalizePosKey(tr.conditionId, tr.assetAddress);

        if (tr.status === "FILLED" && tr.side === "BUY") {
            const existing = openPositions.get(posKey);
            if (existing) {
                existing.totalShares += Number(tr.shares);
                existing.totalInvestedUsdc = round2(
                    existing.totalInvestedUsdc + Number(tr.costUsdc)
                );
            } else {
                openPositions.set(posKey, {
                    posKey,
                    conditionId: tr.conditionId,
                    assetAddress: (tr.assetAddress || tr.conditionId).toLowerCase(),
                    targetAddress: tr.targetAddress.toLowerCase(),
                    outcomeLabel: tr.outcomeLabel || "Yes",
                    marketQuestion: tr.marketQuestion || "",
                    totalShares: Number(tr.shares),
                    totalInvestedUsdc: round2(Number(tr.costUsdc)),
                    openedAt: tr.executedAt,
                    openedInDay: classifyDayBucket(tr.executedAt),
                    containsNewlyAddedSlippage: false,
                    entryTradesCount: 1,
                    newlyAddedTradesCount: 0,
                });
            }
            lastBuyByCond.set(tr.conditionId, tr.executedAt);
            continue;
        }

        if (tr.status === "FILLED" && tr.side === "SELL") {
            const closedPos = data.positions.find(
                (p) =>
                    normalizePosKey(p.conditionId, p.assetAddress) === posKey &&
                    p.status === "CLOSED" &&
                    p.closeReason === "WHALE_SELL" &&
                    Math.abs((p.closedAt ?? p.updatedAt) - tr.executedAt) <= 10_000
            );
            if (closedPos) {
                openPositions.delete(posKey);
                realizedPnl += Number(closedPos.realizedPnlUsdc || 0);
                if (realizedPnl > peakPnl) peakPnl = realizedPnl;
            }
            continue;
        }

        const parsedSlip = parseSlippageRejectionReason(tr.rejectionReason);
        const day = classifyDayBucket(tr.executedAt);
        if (!parsedSlip || (day !== "2026-11-30" && day !== "2026-12-01")) continue;

        const target = data.targets.get(tr.targetAddress.toLowerCase());
        const usableCash = computeUsableCash({
            config: data.config,
            openPositions,
            realizedPnlUsdc: realizedPnl,
            peakRealizedPnlUsdc: peakPnl,
        });

        const prevRealBuy = lastBuyByCond.get(tr.conditionId) ?? 0;
        const prevSlipBuy = lastAcceptedSlippageAtByCond.get(tr.conditionId) ?? 0;
        const lastBuyTs = Math.max(prevRealBuy, prevSlipBuy);
        const secondsSinceLast = lastBuyTs > 0 ? (tr.executedAt - lastBuyTs) / 1000 : null;

        const simInput = buildReplayDecisionInput({
            config: data.config,
            target,
            openPositions,
            usableCashUsdc: usableCash,
            conditionId: tr.conditionId,
            targetAddress: tr.targetAddress,
            targetPrice: tr.targetPrice,
            secondsSinceLastMarketBuy: secondsSinceLast,
        });
        const decision = simulateOrderDecision(simInput);
        const pricing = reconstructPriceFromRejection(
            tr.targetPrice,
            parsedSlip.observedSlippagePct
        );

        const orderUsdc = decision.accepted ? decision.finalOrderUsdc : 0;
        const simShares =
            orderUsdc > 0 ? Math.floor((orderUsdc / pricing.simExecutedPrice) * 100) / 100 : 0;
        const simCostUsdc = round2(simShares * pricing.simExecutedPrice);

        const resolution = data.resolutions.get(posKey) ?? {
            key: posKey,
            conditionId: tr.conditionId,
            assetAddress: (tr.assetAddress || tr.conditionId).toLowerCase(),
            outcomeLabel: tr.outcomeLabel || "Yes",
            status: "UNKNOWN",
            payoutPricePerShare: 0,
            currentMarketPrice: null,
            resolvedAt: null,
            source: "UNKNOWN",
        };

        let realizedDelta = 0;
        let latentDelta = 0;
        if (simShares > 0 && simCostUsdc > 0) {
            if (
                resolution.status === "RESOLVED_WIN" ||
                resolution.status === "RESOLVED_LOSS" ||
                resolution.status === "RESOLVED_CANCELLED"
            ) {
                const payout = round2(simShares * resolution.payoutPricePerShare);
                realizedDelta = round2(payout - simCostUsdc);
            } else if (
                resolution.status === "OPEN" &&
                resolution.currentMarketPrice !== null &&
                resolution.currentMarketPrice >= 0
            ) {
                const val = round2(simShares * resolution.currentMarketPrice);
                latentDelta = round2(val - simCostUsdc);
            }
        }

        if (decision.accepted) {
            lastAcceptedSlippageAtByCond.set(tr.conditionId, tr.executedAt);
        }

        const sellTimes = whaleSellTimestampsByCond.get(tr.conditionId) ?? [];
        const hasSubsequentWhaleSell = sellTimes.some((ts) => ts > tr.executedAt);

        items.push({
            trade: tr,
            targetAlias: target?.alias ?? tr.targetAddress.slice(0, 8),
            dayKey: day,
            observedSlippagePct: parsedSlip.observedSlippagePct,
            historicalMaxPct: parsedSlip.configuredMaxPct,
            marketPrice: pricing.marketPrice,
            simExecutedPrice: pricing.simExecutedPrice,
            usableCashAtT: round2(usableCash),
            acceptedBySizing: decision.accepted,
            secondaryBlockReason: decision.accepted ? undefined : decision.rejectionReason,
            orderUsdc,
            simShares,
            simCostUsdc,
            resolution,
            realizedPnlUsdc: realizedDelta,
            latentPnlUsdc: latentDelta,
            totalPnlUsdc: round2(realizedDelta + latentDelta),
            hasSubsequentWhaleSell,
        });
    }

    return items;
}

export function summarizeMarginalByThresholds(
    items: readonly MarginalSlippageItem[],
    thresholds: readonly number[]
): readonly MarginalThresholdSummary[] {
    return thresholds.map((thresholdPct) => {
        const label = Number.isFinite(thresholdPct) ? `${thresholdPct}%` : "Illimité";
        const buildDay = (dayKey: "2026-11-30" | "2026-12-01") => {
            const sub = items.filter(
                (x) => x.dayKey === dayKey && x.observedSlippagePct <= thresholdPct + 1e-9
            );
            let sizingAcceptedTrades = 0;
            let sizingBlockedTrades = 0;
            let totalStakeUsdc = 0;
            let resolvedCount = 0;
            let winsCount = 0;
            let lossesCount = 0;
            let openCount = 0;
            let missedGainsUsdc = 0;
            let avoidedLossesUsdc = 0;
            let netRealizedDeltaUsdc = 0;
            let netLatentDeltaUsdc = 0;

            for (const item of sub) {
                if (!item.acceptedBySizing || item.simShares <= 0) {
                    sizingBlockedTrades++;
                    continue;
                }
                sizingAcceptedTrades++;
                totalStakeUsdc += item.simCostUsdc;
                if (
                    item.resolution.status === "RESOLVED_WIN" ||
                    item.resolution.status === "RESOLVED_LOSS" ||
                    item.resolution.status === "RESOLVED_CANCELLED"
                ) {
                    resolvedCount++;
                    if (item.realizedPnlUsdc > 0) {
                        winsCount++;
                        missedGainsUsdc += item.realizedPnlUsdc;
                    } else if (item.realizedPnlUsdc < 0) {
                        lossesCount++;
                        avoidedLossesUsdc += Math.abs(item.realizedPnlUsdc);
                    }
                    netRealizedDeltaUsdc += item.realizedPnlUsdc;
                } else {
                    openCount++;
                    netLatentDeltaUsdc += item.latentPnlUsdc;
                }
            }

            return {
                eligibleSlippageTrades: sub.length,
                sizingAcceptedTrades,
                sizingBlockedTrades,
                totalStakeUsdc: round2(totalStakeUsdc),
                resolvedCount,
                winsCount,
                lossesCount,
                openCount,
                missedGainsUsdc: round2(missedGainsUsdc),
                avoidedLossesUsdc: round2(avoidedLossesUsdc),
                netRealizedDeltaUsdc: round2(netRealizedDeltaUsdc),
                netLatentDeltaUsdc: round2(netLatentDeltaUsdc),
                netTotalDeltaUsdc: round2(netRealizedDeltaUsdc + netLatentDeltaUsdc),
            };
        };

        return {
            thresholdPct,
            label,
            byDay: {
                "2026-11-30": buildDay("2026-11-30"),
                "2026-12-01": buildDay("2026-12-01"),
            },
        };
    });
}

/**
 * Exécute un replay séquentiel complet (portefeuille sous contrainte de cash,
 * réinvestissement 50% HWM, cooldown 60s et plafonds d'exposition).
 *
 * `thresholdPct === null` active le mode calibration exacte (baseline historique).
 */
export function runDynamicPortfolioReplay(
    data: SimulationTimelineData,
    thresholdPct: number | null
): ThresholdSimulationResult {
    const initial = buildInitialStateAtT0({
        positions: data.positions,
        tradesFromT0: data.tradesFromT0,
        config: data.config,
        storedPeakRealizedPnl: data.storedPeakRealizedPnl,
    });

    const openPositions = initial.openPositions;
    let realizedPnl = initial.initialRealizedPnl;
    let peakPnl = initial.initialPeakRealizedPnl;

    const lastBuyByCond = new Map<string, number>();
    for (const tr of data.tradesFromNov29Before) {
        if (tr.status === "FILLED" && tr.side === "BUY") {
            const prev = lastBuyByCond.get(tr.conditionId) ?? 0;
            if (tr.executedAt > prev) lastBuyByCond.set(tr.conditionId, tr.executedAt);
        }
    }

    type ReplayEvt =
        | {
              readonly kind: "CLOSE_DB";
              readonly ts: number;
              readonly pos: RawPositionDoc;
          }
        | {
              readonly kind: "CLOSE_RES";
              readonly ts: number;
              readonly posKey: string;
              readonly res: MarketResolutionInfo;
          }
        | {
              readonly kind: "BUY";
              readonly ts: number;
              readonly trade: RawTradeDoc;
              readonly wasFilled: boolean;
              readonly parsedSlip: ParsedSlippageRejection | null;
          }
        | {
              readonly kind: "SELL";
              readonly ts: number;
              readonly trade: RawTradeDoc;
          };

    const events: ReplayEvt[] = [];
    const scheduledDbClosePosKeys = new Set<string>();

    for (const pos of data.positions) {
        if (pos.status === "CLOSED" && pos.closeReason !== "WHALE_SELL") {
            const ts = pos.closedAt ?? pos.updatedAt;
            if (ts >= T_NOV30_START) {
                events.push({ kind: "CLOSE_DB", ts, pos });
                scheduledDbClosePosKeys.add(normalizePosKey(pos.conditionId, pos.assetAddress));
            }
        }
    }

    // Planifier aussi les résolutions Polymarket des rejets slippage sur des marchés sans CLOSE_DB
    const scheduledResKeys = new Set<string>();
    for (const tr of data.tradesFromT0) {
        if (tr.status === "FILLED") {
            events.push({
                kind: tr.side === "BUY" ? "BUY" : "SELL",
                ts: tr.executedAt,
                trade: tr,
                wasFilled: true,
                parsedSlip: null,
            });
            continue;
        }
        const parsedSlip = parseSlippageRejectionReason(tr.rejectionReason);
        if (parsedSlip && tr.side === "BUY") {
            events.push({
                kind: "BUY",
                ts: tr.executedAt,
                trade: tr,
                wasFilled: false,
                parsedSlip,
            });
            const posKey = normalizePosKey(tr.conditionId, tr.assetAddress);
            if (!scheduledDbClosePosKeys.has(posKey) && !scheduledResKeys.has(posKey)) {
                const res = data.resolutions.get(posKey);
                if (
                    res &&
                    (res.status === "RESOLVED_WIN" ||
                        res.status === "RESOLVED_LOSS" ||
                        res.status === "RESOLVED_CANCELLED") &&
                    res.resolvedAt !== null
                ) {
                    scheduledResKeys.add(posKey);
                    events.push({
                        kind: "CLOSE_RES",
                        ts: Math.max(tr.executedAt + 1, res.resolvedAt),
                        posKey,
                        res,
                    });
                }
            }
        }
    }

    events.sort((a, b) => {
        if (a.ts !== b.ts) return a.ts - b.ts;
        const rank = (k: ReplayEvt["kind"]) =>
            k === "CLOSE_DB" || k === "CLOSE_RES" ? 0 : k === "SELL" ? 1 : 2;
        return rank(a.kind) - rank(b.kind);
    });

    const entryStats: Record<"2026-11-30" | "2026-12-01", ReturnType<typeof emptyDayStat>> = {
        "2026-11-30": emptyDayStat(),
        "2026-12-01": emptyDayStat(),
    };

    const closeStats: Record<"2026-11-30" | "2026-12-01", ReturnType<typeof emptyCloseDayStat>> = {
        "2026-11-30": emptyCloseDayStat(),
        "2026-12-01": emptyCloseDayStat(),
    };

    // Suivi par trade individuel/position pour répartir le PnL sur l'Entry Day (même en cas de multi-achats)
    const entrySlicesByPosKey = new Map<
        string,
        Array<{
            day: "BEFORE" | "2026-11-30" | "2026-12-01" | "AFTER";
            shares: number;
            costUsdc: number;
        }>
    >();
    for (const [k, pos] of openPositions.entries()) {
        entrySlicesByPosKey.set(k, [
            { day: "BEFORE", shares: pos.totalShares, costUsdc: pos.totalInvestedUsdc },
        ]);
    }

    let calibrationMismatches = 0;

    const settlePosition = (
        posKey: string,
        closeTs: number,
        payoutPricePerShare: number,
        outcomeKind: "WIN" | "LOSS" | "CANCELLED" | "WHALE_SELL",
        exactHistoricalOverride?: {
            totalShares: number;
            totalInvestedUsdc: number;
            settledPayoutUsdc: number;
            realizedPnlUsdc: number;
        }
    ): void => {
        const simPos = openPositions.get(posKey);
        if (!simPos || simPos.totalShares <= 0) return;

        openPositions.delete(posKey);
        const slices = entrySlicesByPosKey.get(posKey) ?? [];
        entrySlicesByPosKey.delete(posKey);

        let totalPayout: number;
        let totalCost: number;
        let pnl: number;

        if (
            exactHistoricalOverride &&
            !simPos.containsNewlyAddedSlippage &&
            Math.abs(simPos.totalShares - exactHistoricalOverride.totalShares) < 0.05 &&
            Math.abs(simPos.totalInvestedUsdc - exactHistoricalOverride.totalInvestedUsdc) < 0.05
        ) {
            totalPayout = exactHistoricalOverride.settledPayoutUsdc;
            totalCost = exactHistoricalOverride.totalInvestedUsdc;
            pnl = exactHistoricalOverride.realizedPnlUsdc;
        } else {
            totalCost = round2(simPos.totalInvestedUsdc);
            totalPayout = round2(simPos.totalShares * payoutPricePerShare);
            pnl = round2(totalPayout - totalCost);
        }

        realizedPnl += pnl;
        if (realizedPnl > peakPnl) peakPnl = realizedPnl;

        const closeDay = classifyDayBucket(closeTs);
        if (closeDay === "2026-11-30" || closeDay === "2026-12-01") {
            const c = closeStats[closeDay];
            c.closedCount++;
            c.realizedPnlUsdc = round2(c.realizedPnlUsdc + pnl);
            if (outcomeKind === "WHALE_SELL") c.whaleSellCount++;
            else if (outcomeKind === "CANCELLED") c.cancelledCount++;
            else if (pnl > 0 || outcomeKind === "WIN") c.winsCount++;
            else c.lossesCount++;
        }

        // Répartir le PnL réalisé proportionnellement aux tranches d'entrée (BEFORE / Nov30 / Dec1)
        const sumShares = slices.reduce((s, sl) => s + sl.shares, 0);
        for (const sl of slices) {
            if (sl.day !== "2026-11-30" && sl.day !== "2026-12-01") continue;
            const e = entryStats[sl.day];
            const ratio = sumShares > 0 ? sl.shares / sumShares : 1 / Math.max(1, slices.length);
            const slicePayout = round2(totalPayout * ratio);
            const slicePnl = round2(slicePayout - sl.costUsdc);
            e.resolvedCount++;
            e.realizedPnlUsdc = round2(e.realizedPnlUsdc + slicePnl);
            if (outcomeKind === "CANCELLED") e.cancelledCount++;
            else if (slicePnl > 0 || outcomeKind === "WIN") e.winsCount++;
            else e.lossesCount++;
        }
    };

    for (const evt of events) {
        if (evt.kind === "CLOSE_DB") {
            const key = normalizePosKey(evt.pos.conditionId, evt.pos.assetAddress);
            const payoutPerShare =
                evt.pos.closeReason === "RESOLVED_WIN"
                    ? 1.0
                    : evt.pos.closeReason === "RESOLVED_LOSS"
                      ? 0.0
                      : evt.pos.totalShares > 0
                        ? Math.min(
                              1,
                              Math.max(
                                  0,
                                  Number(evt.pos.settledPayoutUsdc ?? 0) / evt.pos.totalShares
                              )
                          )
                        : 0.5;
            const outcomeKind =
                evt.pos.closeReason === "RESOLVED_WIN"
                    ? "WIN"
                    : evt.pos.closeReason === "RESOLVED_CANCELLED"
                      ? "CANCELLED"
                      : "LOSS";
            settlePosition(key, evt.ts, payoutPerShare, outcomeKind, {
                totalShares: evt.pos.totalShares,
                totalInvestedUsdc: evt.pos.totalInvestedUsdc,
                settledPayoutUsdc: Number(evt.pos.settledPayoutUsdc ?? 0),
                realizedPnlUsdc: Number(evt.pos.realizedPnlUsdc ?? 0),
            });
            continue;
        }

        if (evt.kind === "CLOSE_RES") {
            const payoutPerShare = evt.res.payoutPricePerShare;
            const outcomeKind =
                evt.res.status === "RESOLVED_WIN"
                    ? "WIN"
                    : evt.res.status === "RESOLVED_CANCELLED"
                      ? "CANCELLED"
                      : "LOSS";
            settlePosition(evt.posKey, evt.ts, payoutPerShare, outcomeKind);
            continue;
        }

        if (evt.kind === "SELL") {
            const key = normalizePosKey(evt.trade.conditionId, evt.trade.assetAddress);
            const closedDoc = data.positions.find(
                (p) =>
                    normalizePosKey(p.conditionId, p.assetAddress) === key &&
                    p.status === "CLOSED" &&
                    p.closeReason === "WHALE_SELL" &&
                    Math.abs((p.closedAt ?? p.updatedAt) - evt.ts) <= 10_000
            );
            settlePosition(
                key,
                evt.ts,
                evt.trade.executedPrice,
                "WHALE_SELL",
                closedDoc
                    ? {
                          totalShares: closedDoc.totalShares,
                          totalInvestedUsdc: closedDoc.totalInvestedUsdc,
                          settledPayoutUsdc: Number(closedDoc.settledPayoutUsdc ?? 0),
                          realizedPnlUsdc: Number(closedDoc.realizedPnlUsdc ?? 0),
                      }
                    : undefined
            );
            continue;
        }

        // BUY event
        const tr = evt.trade;
        const entryDay = classifyDayBucket(tr.executedAt);

        // 1. Test du filtre slippage
        let passesSlippage = false;
        let simExecPrice = tr.executedPrice;
        if (thresholdPct === null) {
            passesSlippage = evt.wasFilled;
        } else if (evt.wasFilled) {
            const info = reconstructMarketPriceFromFilledBuy(tr.targetPrice, tr.executedPrice);
            passesSlippage = info.marketSlippagePct <= thresholdPct + 1e-9;
            simExecPrice = tr.executedPrice;
        } else if (evt.parsedSlip) {
            passesSlippage = evt.parsedSlip.observedSlippagePct <= thresholdPct + 1e-9;
            const info = reconstructPriceFromRejection(
                tr.targetPrice,
                evt.parsedSlip.observedSlippagePct
            );
            simExecPrice = info.simExecutedPrice;
        }

        if (!passesSlippage) {
            if (evt.wasFilled && (entryDay === "2026-11-30" || entryDay === "2026-12-01")) {
                entryStats[entryDay].evictedOrBlockedTrades++;
            }
            continue;
        }

        // 2. Test du sizing & des garde-fous
        const usableCash = computeUsableCash({
            config: data.config,
            openPositions,
            realizedPnlUsdc: realizedPnl,
            peakRealizedPnlUsdc: peakPnl,
        });
        const prevBuy = lastBuyByCond.get(tr.conditionId) ?? 0;
        const secondsSinceLast = prevBuy > 0 ? (tr.executedAt - prevBuy) / 1000 : null;
        const target = data.targets.get(tr.targetAddress.toLowerCase());

        const decision = simulateOrderDecision(
            buildReplayDecisionInput({
                config: data.config,
                target,
                openPositions,
                usableCashUsdc: usableCash,
                conditionId: tr.conditionId,
                targetAddress: tr.targetAddress,
                targetPrice: tr.targetPrice,
                secondsSinceLastMarketBuy: secondsSinceLast,
            })
        );

        if (thresholdPct === null && evt.wasFilled) {
            if (!decision.accepted) {
                calibrationMismatches++;
            }
            // En mode calibration, on utilise exactement le fill réel s'il y a un écart minime d'arrondi de cash
            const shares = decision.accepted
                ? Math.floor((decision.finalOrderUsdc / tr.executedPrice) * 100) / 100
                : 0;
            const simCost = round2(shares * tr.executedPrice);
            if (!decision.accepted || Math.abs(simCost - tr.costUsdc) > 0.05) {
                // Tolérance sur un éventuel delta métriques async, mais on conserve l'exact historique en calibration
                if (decision.accepted && Math.abs(simCost - tr.costUsdc) > 0.25) {
                    calibrationMismatches++;
                }
            }
            const actualShares = Number(tr.shares);
            const actualCost = round2(Number(tr.costUsdc));
            const key = normalizePosKey(tr.conditionId, tr.assetAddress);
            const existing = openPositions.get(key);
            if (existing) {
                existing.totalShares = Number((existing.totalShares + actualShares).toFixed(4));
                existing.totalInvestedUsdc = round2(existing.totalInvestedUsdc + actualCost);
                existing.entryTradesCount++;
            } else {
                openPositions.set(key, {
                    posKey: key,
                    conditionId: tr.conditionId,
                    assetAddress: (tr.assetAddress || tr.conditionId).toLowerCase(),
                    targetAddress: tr.targetAddress.toLowerCase(),
                    outcomeLabel: tr.outcomeLabel || "Yes",
                    marketQuestion: tr.marketQuestion || "",
                    totalShares: actualShares,
                    totalInvestedUsdc: actualCost,
                    openedAt: tr.executedAt,
                    openedInDay: entryDay,
                    containsNewlyAddedSlippage: false,
                    entryTradesCount: 1,
                    newlyAddedTradesCount: 0,
                });
            }
            const slices = entrySlicesByPosKey.get(key) ?? [];
            slices.push({ day: entryDay, shares: actualShares, costUsdc: actualCost });
            entrySlicesByPosKey.set(key, slices);
            lastBuyByCond.set(tr.conditionId, tr.executedAt);

            if (entryDay === "2026-11-30" || entryDay === "2026-12-01") {
                const e = entryStats[entryDay];
                e.tradesFilled++;
                e.investedUsdc = round2(e.investedUsdc + actualCost);
            }
            continue;
        }

        if (!decision.accepted || decision.finalOrderUsdc < 1.0) {
            if (evt.wasFilled && (entryDay === "2026-11-30" || entryDay === "2026-12-01")) {
                entryStats[entryDay].evictedOrBlockedTrades++;
            }
            continue;
        }

        const shares = Math.floor((decision.finalOrderUsdc / simExecPrice) * 100) / 100;
        const actualCost = round2(shares * simExecPrice);
        if (shares <= 0 || actualCost <= 0) continue;

        const key = normalizePosKey(tr.conditionId, tr.assetAddress);
        const existing = openPositions.get(key);
        if (existing) {
            existing.totalShares = Number((existing.totalShares + shares).toFixed(4));
            existing.totalInvestedUsdc = round2(existing.totalInvestedUsdc + actualCost);
            existing.entryTradesCount++;
            if (!evt.wasFilled) {
                existing.containsNewlyAddedSlippage = true;
                existing.newlyAddedTradesCount++;
            }
        } else {
            openPositions.set(key, {
                posKey: key,
                conditionId: tr.conditionId,
                assetAddress: (tr.assetAddress || tr.conditionId).toLowerCase(),
                targetAddress: tr.targetAddress.toLowerCase(),
                outcomeLabel: tr.outcomeLabel || "Yes",
                marketQuestion: tr.marketQuestion || "",
                totalShares: shares,
                totalInvestedUsdc: actualCost,
                openedAt: tr.executedAt,
                openedInDay: entryDay,
                containsNewlyAddedSlippage: !evt.wasFilled,
                entryTradesCount: 1,
                newlyAddedTradesCount: evt.wasFilled ? 0 : 1,
            });
        }

        const slices = entrySlicesByPosKey.get(key) ?? [];
        slices.push({ day: entryDay, shares, costUsdc: actualCost });
        entrySlicesByPosKey.set(key, slices);
        lastBuyByCond.set(tr.conditionId, tr.executedAt);

        if (entryDay === "2026-11-30" || entryDay === "2026-12-01") {
            const e = entryStats[entryDay];
            e.tradesFilled++;
            if (!evt.wasFilled) e.newlyAddedTrades++;
            e.investedUsdc = round2(e.investedUsdc + actualCost);
        }
    }

    // Valorisation des positions encore ouvertes en fin de replay (réalisées hors fenêtre ou encore OPEN)
    const latentByDay: Record<
        "2026-11-30" | "2026-12-01",
        { openCount: number; latentPnl: number }
    > = {
        "2026-11-30": { openCount: 0, latentPnl: 0 },
        "2026-12-01": { openCount: 0, latentPnl: 0 },
    };

    for (const [posKey, pos] of openPositions.entries()) {
        if (pos.totalShares <= 0) continue;
        const dbOpen = data.positions.find(
            (p) => normalizePosKey(p.conditionId, p.assetAddress) === posKey && p.status === "OPEN"
        );
        const res = data.resolutions.get(posKey);
        const livePrice =
            res?.status === "RESOLVED_WIN"
                ? 1.0
                : res?.status === "RESOLVED_LOSS"
                  ? 0.0
                  : res?.status === "RESOLVED_CANCELLED"
                    ? res.payoutPricePerShare
                    : (res?.currentMarketPrice ?? dbOpen?.currentMarketPrice ?? null);

        const slices = entrySlicesByPosKey.get(posKey) ?? [];
        const sumShares = slices.reduce((s, sl) => s + sl.shares, 0);

        for (const sl of slices) {
            if (sl.day !== "2026-11-30" && sl.day !== "2026-12-01") continue;
            const l = latentByDay[sl.day];
            l.openCount++;
            if (livePrice !== null && Number.isFinite(livePrice)) {
                const ratio = sumShares > 0 ? sl.shares / sumShares : 1;
                const val = round2(pos.totalShares * livePrice * ratio);
                l.latentPnl = round2(l.latentPnl + (val - sl.costUsdc));
            }
        }
    }

    const buildEntrySummary = (day: "2026-11-30" | "2026-12-01"): DaySummaryMetrics => {
        const e = entryStats[day];
        const l = latentByDay[day];
        return {
            ...e,
            openCount: l.openCount,
            latentPnlUsdc: l.latentPnl,
            totalPnlUsdc: round2(e.realizedPnlUsdc + l.latentPnl),
        };
    };

    const nov30Entry = buildEntrySummary("2026-11-30");
    const dec01Entry = buildEntrySummary("2026-12-01");

    const nov30Close: CloseDaySummaryMetrics = { ...closeStats["2026-11-30"] };
    const dec01Close: CloseDaySummaryMetrics = { ...closeStats["2026-12-01"] };

    const totalTwoDaysEntry: DaySummaryMetrics = {
        tradesFilled: nov30Entry.tradesFilled + dec01Entry.tradesFilled,
        newlyAddedTrades: nov30Entry.newlyAddedTrades + dec01Entry.newlyAddedTrades,
        evictedOrBlockedTrades:
            nov30Entry.evictedOrBlockedTrades + dec01Entry.evictedOrBlockedTrades,
        investedUsdc: round2(nov30Entry.investedUsdc + dec01Entry.investedUsdc),
        resolvedCount: nov30Entry.resolvedCount + dec01Entry.resolvedCount,
        winsCount: nov30Entry.winsCount + dec01Entry.winsCount,
        lossesCount: nov30Entry.lossesCount + dec01Entry.lossesCount,
        cancelledCount: nov30Entry.cancelledCount + dec01Entry.cancelledCount,
        openCount: nov30Entry.openCount + dec01Entry.openCount,
        realizedPnlUsdc: round2(nov30Entry.realizedPnlUsdc + dec01Entry.realizedPnlUsdc),
        latentPnlUsdc: round2(nov30Entry.latentPnlUsdc + dec01Entry.latentPnlUsdc),
        totalPnlUsdc: round2(nov30Entry.totalPnlUsdc + dec01Entry.totalPnlUsdc),
    };

    const totalTwoDaysClose: CloseDaySummaryMetrics = {
        closedCount: nov30Close.closedCount + dec01Close.closedCount,
        winsCount: nov30Close.winsCount + dec01Close.winsCount,
        lossesCount: nov30Close.lossesCount + dec01Close.lossesCount,
        cancelledCount: nov30Close.cancelledCount + dec01Close.cancelledCount,
        whaleSellCount: nov30Close.whaleSellCount + dec01Close.whaleSellCount,
        realizedPnlUsdc: round2(nov30Close.realizedPnlUsdc + dec01Close.realizedPnlUsdc),
    };

    const endCash = computeUsableCash({
        config: data.config,
        openPositions,
        realizedPnlUsdc: realizedPnl,
        peakRealizedPnlUsdc: peakPnl,
    });

    return {
        thresholdPct: thresholdPct ?? -1,
        label:
            thresholdPct === null
                ? "Baseline Réel"
                : Number.isFinite(thresholdPct)
                  ? `${thresholdPct}%`
                  : "Illimité",
        calibrationMismatches,
        entryByDay: {
            "2026-11-30": nov30Entry,
            "2026-12-01": dec01Entry,
        },
        closeByDay: {
            "2026-11-30": nov30Close,
            "2026-12-01": dec01Close,
        },
        totalTwoDaysEntry,
        totalTwoDaysClose,
        endOfPeriodUsableCash: round2(endCash),
        endOfPeriodRealizedPnl: round2(realizedPnl),
        endOfPeriodPeakPnl: round2(peakPnl),
    };
}

function parseJsonArray(val: string[] | string | undefined): unknown[] {
    if (Array.isArray(val)) return val;
    if (typeof val === "string") {
        try {
            const parsed = JSON.parse(val);
            return Array.isArray(parsed) ? parsed : [];
        } catch {
            return [];
        }
    }
    return [];
}

function parseClosedTimeMs(closedTime?: string): number | null {
    if (!closedTime) return null;
    let normalized = closedTime.trim().replace(" ", "T");
    if (/\+\d{2}$/.test(normalized)) normalized = `${normalized}:00`;
    if (!/[Z+-]\d{2}:?\d{2}$|Z$/i.test(normalized)) normalized = `${normalized}Z`;
    const ms = new Date(normalized).getTime();
    return Number.isFinite(ms) ? ms : null;
}

async function resolveMarketFromPolymarket(params: {
    readonly conditionId: string;
    readonly assetAddress: string;
    readonly outcomeLabel: string;
    readonly marketSlug?: string;
}): Promise<MarketResolutionInfo> {
    const key = normalizePosKey(params.conditionId, params.assetAddress);
    const targetOutcome = (params.outcomeLabel || "Yes").trim().toLowerCase();
    const targetAsset = params.assetAddress.trim().toLowerCase();

    let clobClosed = false;
    let clobTokens: Array<{
        token_id?: string;
        outcome?: string;
        winner?: boolean;
        price?: number | string;
    }> = [];
    let clobAcceptingOrders: boolean | undefined;

    try {
        const res = await fetch(`${CLOB_API_URL}/markets/${params.conditionId}`, {
            signal: AbortSignal.timeout(7000),
        });
        if (res.ok) {
            const json = (await res.json()) as {
                closed?: boolean;
                accepting_orders?: boolean;
                tokens?: typeof clobTokens;
                data?: { closed?: boolean; accepting_orders?: boolean; tokens?: typeof clobTokens };
            };
            const data = json.data ?? json;
            clobClosed = data?.closed === true;
            clobAcceptingOrders = data?.accepting_orders;
            clobTokens = Array.isArray(data?.tokens) ? data.tokens : [];
        }
    } catch {
        // Fallback Gamma
    }

    interface GammaMarketEntry {
        conditionId?: string;
        closed?: boolean;
        umaResolutionStatus?: string;
        closedTime?: string;
        endDate?: string;
        outcomes?: string[] | string;
        outcomePrices?: string[] | string;
        tokens?: Array<{ outcome?: string; winner?: boolean }>;
    }
    let gammaMarket: GammaMarketEntry | null = null;

    for (const suffix of ["&closed=true", ""]) {
        try {
            const url = `${GAMMA_API_URL}/markets?condition_ids=${params.conditionId}${suffix}`;
            const res = await fetch(url, { signal: AbortSignal.timeout(7000) });
            if (res.ok) {
                const arr = (await res.json()) as GammaMarketEntry[];
                if (Array.isArray(arr)) {
                    const matched = arr.find(
                        (m) => m?.conditionId?.toLowerCase() === params.conditionId.toLowerCase()
                    );
                    if (matched) {
                        gammaMarket = matched;
                        break;
                    }
                }
            }
        } catch {
            // Ignoré
        }
    }

    const gammaResolvedAt = parseClosedTimeMs(gammaMarket?.closedTime);

    // 1. Gagnant explicite CLOB
    if (clobClosed && clobTokens.length > 0) {
        const winToken = clobTokens.find((t) => t.winner === true);
        if (winToken) {
            const matchesAsset =
                winToken.token_id && winToken.token_id.trim().toLowerCase() === targetAsset;
            const matchesOutcome =
                winToken.outcome && winToken.outcome.trim().toLowerCase() === targetOutcome;
            const isWin = Boolean(matchesAsset || matchesOutcome);
            return {
                key,
                conditionId: params.conditionId,
                assetAddress: targetAsset,
                outcomeLabel: params.outcomeLabel,
                status: isWin ? "RESOLVED_WIN" : "RESOLVED_LOSS",
                payoutPricePerShare: isWin ? 1.0 : 0.0,
                currentMarketPrice: isWin ? 1.0 : 0.0,
                resolvedAt: gammaResolvedAt ?? parseClosedTimeMs(gammaMarket?.endDate),
                source: "CLOB_GAMMA",
                winningOutcome: winToken.outcome,
            };
        }
    }

    // 2. Gamma fermé / résolu
    if (gammaMarket?.closed === true) {
        const winToken = gammaMarket.tokens?.find((t) => t.winner === true);
        if (winToken?.outcome) {
            const isWin = winToken.outcome.trim().toLowerCase() === targetOutcome;
            return {
                key,
                conditionId: params.conditionId,
                assetAddress: targetAsset,
                outcomeLabel: params.outcomeLabel,
                status: isWin ? "RESOLVED_WIN" : "RESOLVED_LOSS",
                payoutPricePerShare: isWin ? 1.0 : 0.0,
                currentMarketPrice: isWin ? 1.0 : 0.0,
                resolvedAt: gammaResolvedAt ?? parseClosedTimeMs(gammaMarket.endDate),
                source: "CLOB_GAMMA",
                winningOutcome: winToken.outcome,
            };
        }

        const gammaPrices = parseJsonArray(gammaMarket.outcomePrices).map(Number);
        const gammaOutcomes = parseJsonArray(gammaMarket.outcomes).map((o) => String(o));
        const winIdx = gammaPrices.findIndex((p) => Number.isFinite(p) && p >= 0.99);
        if (winIdx >= 0 && gammaOutcomes[winIdx]) {
            const winningOutcome = gammaOutcomes[winIdx] ?? "";
            const isWin = winningOutcome.trim().toLowerCase() === targetOutcome;
            return {
                key,
                conditionId: params.conditionId,
                assetAddress: targetAsset,
                outcomeLabel: params.outcomeLabel,
                status: isWin ? "RESOLVED_WIN" : "RESOLVED_LOSS",
                payoutPricePerShare: isWin ? 1.0 : 0.0,
                currentMarketPrice: isWin ? 1.0 : 0.0,
                resolvedAt: gammaResolvedAt ?? parseClosedTimeMs(gammaMarket.endDate),
                source: "CLOB_GAMMA",
                winningOutcome,
            };
        }

        const clobAllMid =
            clobClosed &&
            clobAcceptingOrders === false &&
            clobTokens.length > 0 &&
            clobTokens.every((t) => t.winner !== true) &&
            clobTokens.every((t) => {
                const p = Number(t.price);
                return Number.isFinite(p) && p >= 0.48 && p <= 0.52;
            });

        if (
            clobAllMid ||
            (gammaMarket.umaResolutionStatus === "resolved" &&
                gammaPrices.length > 0 &&
                gammaPrices.every((p) => Number.isFinite(p) && p >= 0 && p < 0.99))
        ) {
            const idx = gammaOutcomes.findIndex((o) => o.trim().toLowerCase() === targetOutcome);
            const matchedP = idx >= 0 ? gammaPrices[idx] : undefined;
            const payout = matchedP !== undefined && Number.isFinite(matchedP) ? matchedP : 0.5;
            return {
                key,
                conditionId: params.conditionId,
                assetAddress: targetAsset,
                outcomeLabel: params.outcomeLabel,
                status: "RESOLVED_CANCELLED",
                payoutPricePerShare: payout,
                currentMarketPrice: payout,
                resolvedAt: gammaResolvedAt ?? parseClosedTimeMs(gammaMarket.endDate),
                source: "CLOB_GAMMA",
            };
        }
    }

    // 3. Marché toujours ouvert : prix actuel
    let livePrice: number | null = null;
    const matchedToken = clobTokens.find(
        (t) =>
            (t.token_id && t.token_id.trim().toLowerCase() === targetAsset) ||
            (t.outcome && t.outcome.trim().toLowerCase() === targetOutcome)
    );
    if (matchedToken?.price !== undefined) {
        const p = Number(matchedToken.price);
        if (Number.isFinite(p) && p >= 0 && p <= 1) livePrice = p;
    }

    if (livePrice === null && gammaMarket) {
        const gammaPrices = parseJsonArray(gammaMarket.outcomePrices).map(Number);
        const gammaOutcomes = parseJsonArray(gammaMarket.outcomes).map((o) => String(o));
        const idx = gammaOutcomes.findIndex((o) => o.trim().toLowerCase() === targetOutcome);
        if (idx >= 0 && Number.isFinite(gammaPrices[idx])) {
            livePrice = gammaPrices[idx] ?? null;
        }
    }

    if (livePrice === null && /^\d+$/.test(params.assetAddress)) {
        try {
            const pRes = await fetch(
                `${CLOB_API_URL}/price?token_id=${params.assetAddress}&side=sell`,
                { signal: AbortSignal.timeout(4000) }
            );
            if (pRes.ok) {
                const pJson = (await pRes.json()) as { price?: string | number };
                const p = Number(pJson?.price);
                if (Number.isFinite(p) && p >= 0 && p <= 1) livePrice = p;
            }
        } catch {
            // Ignoré
        }
    }

    return {
        key,
        conditionId: params.conditionId,
        assetAddress: targetAsset,
        outcomeLabel: params.outcomeLabel,
        status:
            livePrice !== null || clobTokens.length > 0 || gammaMarket !== null
                ? "OPEN"
                : "UNKNOWN",
        payoutPricePerShare: 0,
        currentMarketPrice: livePrice,
        resolvedAt: null,
        source:
            livePrice !== null || clobTokens.length > 0 || gammaMarket !== null
                ? "CLOB_GAMMA"
                : "UNKNOWN",
    };
}

export async function fetchMongoSnapshot(rootDir: string): Promise<{
    readonly config: RawConfigDoc | null;
    readonly targets: readonly RawTargetDoc[];
    readonly positions: readonly RawPositionDoc[];
    readonly trades: readonly RawTradeDoc[];
}> {
    const env = await parseEnvFile(join(rootDir, ".env"));
    const dbName = env.MONGO_INITDB_DATABASE?.trim() || "polymarket_copy";
    const nov29MarginStart = T_NOV30_START - 24 * 3600_000;

    const mongoJs = `
const cfg = db.configs.findOne({key:"singleton"}, {discordWebhookUrl:0});
const targets = db.targets.find({}, {
  address:1, alias:1, enabled:1, weightMultiplier:1, maxUsdcPerTrade:1,
  sizingModeOverride:1, fixedAmountUsdc:1, maxExposureUsdc:1, minWhaleTradeUsdc:1,
  copySellOrders:1, minPrice:1, maxPrice:1
}).toArray();
const positions = db.positions.find({}, {
  positionId:1, conditionId:1, assetAddress:1, marketSlug:1, marketQuestion:1, outcomeLabel:1,
  status:1, closeReason:1, settledPayoutUsdc:1, realizedPnlUsdc:1, totalShares:1, avgEntryPrice:1,
  totalInvestedUsdc:1, currentMarketPrice:1, targetAddress:1, openedAt:1, closedAt:1, updatedAt:1
}).toArray();
const trades = db.trades.find(
  {
    executedAt: { $gte: ${nov29MarginStart} },
    $or: [
      { status: "FILLED" },
      { rejectionReason: /SLIPPAGE|CARNET/i }
    ]
  },
  {
    tradeId:1, detectedTradeId:1, targetAddress:1, conditionId:1, assetAddress:1, marketSlug:1,
    marketQuestion:1, outcomeLabel:1, side:1, targetPrice:1, executedPrice:1, slippagePercent:1,
    shares:1, costUsdc:1, status:1, rejectionReason:1, isDryRun:1, executedAt:1
  }
).sort({ executedAt: 1 }).toArray();
print(JSON.stringify({ config: cfg, targets, positions, trades }));
`;

    const jsB64 = btoa(mongoJs);
    const shellCmd = [
        `DB=${JSON.stringify(dbName)}`,
        `SCRIPT=$(echo ${jsB64} | base64 -d)`,
        'if [ -n "$MONGO_INITDB_ROOT_USERNAME" ] && [ -n "$MONGO_INITDB_ROOT_PASSWORD" ]; then',
        '  exec mongosh --quiet -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin "$DB" --eval "$SCRIPT"',
        "else",
        '  exec mongosh --quiet "$DB" --eval "$SCRIPT"',
        "fi",
    ].join("\n");

    const out = await new Deno.Command("docker", {
        args: ["exec", LOCAL_MONGO_CONTAINER, "sh", "-ec", shellCmd],
        cwd: rootDir,
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
    }).output();

    if (out.code !== 0) {
        throw new Error(`Erreur mongosh: ${new TextDecoder().decode(out.stderr)}`);
    }

    const stdout = new TextDecoder().decode(out.stdout);
    const lines = stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.startsWith("{") && l.endsWith("}"));
    const lastJson = lines[lines.length - 1];
    if (!lastJson) {
        throw new Error("Sortie mongosh vide ou invalide");
    }
    return JSON.parse(lastJson);
}

export async function resolveAllNeededMarkets(params: {
    readonly positions: readonly RawPositionDoc[];
    readonly tradesFromT0: readonly RawTradeDoc[];
    readonly cachePath: string;
}): Promise<Map<string, MarketResolutionInfo>> {
    const result = new Map<string, MarketResolutionInfo>();

    // Charger le cache disque éventuel
    const cachedMap = new Map<string, MarketResolutionInfo>();
    try {
        const raw = await Deno.readTextFile(params.cachePath);
        const parsed = JSON.parse(raw) as MarketResolutionInfo[];
        for (const item of parsed) {
            if (item?.key && item.status !== "OPEN" && item.status !== "UNKNOWN") {
                cachedMap.set(item.key, item);
            }
        }
    } catch {
        // Cache absent
    }

    // 1. Indexer les résolutions déjà connues dans `positions`
    for (const pos of params.positions) {
        const key = normalizePosKey(pos.conditionId, pos.assetAddress);

        if (pos.status === "CLOSED" && pos.closeReason !== "WHALE_SELL") {
            const payoutPerShare =
                pos.closeReason === "RESOLVED_WIN"
                    ? 1.0
                    : pos.closeReason === "RESOLVED_LOSS"
                      ? 0.0
                      : pos.totalShares > 0
                        ? Math.min(
                              1,
                              Math.max(0, Number(pos.settledPayoutUsdc ?? 0) / pos.totalShares)
                          )
                        : 0.5;
            result.set(key, {
                key,
                conditionId: pos.conditionId,
                assetAddress: pos.assetAddress.toLowerCase(),
                outcomeLabel: pos.outcomeLabel || "Yes",
                status:
                    pos.closeReason === "RESOLVED_WIN"
                        ? "RESOLVED_WIN"
                        : pos.closeReason === "RESOLVED_CANCELLED"
                          ? "RESOLVED_CANCELLED"
                          : "RESOLVED_LOSS",
                payoutPricePerShare: payoutPerShare,
                currentMarketPrice: payoutPerShare,
                resolvedAt: pos.closedAt ?? pos.updatedAt,
                source: "DB_POSITION",
            });
        }
    }

    // 2. Identifier les marchés à interroger via Polymarket CLOB/Gamma
    const toFetch: Array<{
        key: string;
        conditionId: string;
        assetAddress: string;
        outcomeLabel: string;
        marketSlug?: string;
    }> = [];
    const queued = new Set<string>();

    for (const tr of params.tradesFromT0) {
        const parsedSlip = parseSlippageRejectionReason(tr.rejectionReason);
        if (!parsedSlip) continue;
        const key = normalizePosKey(tr.conditionId, tr.assetAddress);
        if (result.has(key) || queued.has(key)) continue;

        const cached = cachedMap.get(key);
        if (cached) {
            result.set(key, cached);
            continue;
        }
        queued.add(key);
        toFetch.push({
            key,
            conditionId: tr.conditionId,
            assetAddress: (tr.assetAddress || tr.conditionId).toLowerCase(),
            outcomeLabel: tr.outcomeLabel || "Yes",
            marketSlug: tr.marketSlug,
        });
    }

    // Interroger aussi les positions encore OPEN du 30 nov. / 1er déc. pour vérifier leur cours live / résolution récente
    for (const pos of params.positions) {
        if (pos.status !== "OPEN") continue;
        const key = normalizePosKey(pos.conditionId, pos.assetAddress);
        if (result.has(key) || queued.has(key)) continue;
        queued.add(key);
        toFetch.push({
            key,
            conditionId: pos.conditionId,
            assetAddress: pos.assetAddress.toLowerCase(),
            outcomeLabel: pos.outcomeLabel || "Yes",
            marketSlug: pos.marketSlug,
        });
    }

    if (toFetch.length > 0) {
        console.log(`🔎 Interrogation Polymarket CLOB/Gamma pour ${toFetch.length} marché(s)...`);
        const concurrency = 8;
        let idx = 0;
        const workers = Array.from({ length: Math.min(concurrency, toFetch.length) }, async () => {
            while (idx < toFetch.length) {
                const curIdx = idx++;
                const item = toFetch[curIdx];
                if (!item) break;
                const resolved = await resolveMarketFromPolymarket(item);
                result.set(item.key, resolved);
            }
        });
        await Promise.all(workers);

        const toPersist = Array.from(result.values()).filter(
            (v) => v.source === "CLOB_GAMMA" && v.status !== "OPEN" && v.status !== "UNKNOWN"
        );
        await Deno.writeTextFile(params.cachePath, JSON.stringify(toPersist, null, 2));
    }

    return result;
}

function formatSignedUsd(n: number): string {
    const sign = n > 0 ? "+" : n < 0 ? "-" : "";
    return `${sign}$${Math.abs(n).toFixed(2)}`;
}

function parseThresholdArgs(args: readonly string[]): readonly number[] {
    const arg = args.find((a) => a.startsWith("--thresholds="));
    if (!arg) return DEFAULT_THRESHOLDS;
    const raw = arg.slice("--thresholds=".length);
    return raw.split(",").map((part) => {
        const clean = part.trim().toLowerCase();
        if (clean === "inf" || clean === "unlimited" || clean === "illimite") return Infinity;
        const num = Number(clean);
        if (!Number.isFinite(num) || num <= 0) {
            throw new Error(`Seuil invalide : ${part}`);
        }
        return num;
    });
}

async function main(): Promise<void> {
    const rootDir = resolve(fileURLToPath(new URL("../", import.meta.url)));
    const thresholds = parseThresholdArgs(Deno.args);
    const cachePath = join(rootDir, "backups", "polymarket-resolutions-cache.json");

    console.log("📦 Chargement des données semi-prod depuis MongoDB local...");
    const snap = await fetchMongoSnapshot(rootDir);
    const config = normalizeRiskConfig(snap.config);
    const targets = buildTargetMap(snap.targets);

    const tradesFromNov29Before = snap.trades.filter((t) => t.executedAt < T_NOV30_START);
    const tradesFromT0 = snap.trades.filter((t) => t.executedAt >= T_NOV30_START);

    const resolutions = await resolveAllNeededMarkets({
        positions: snap.positions,
        tradesFromT0,
        cachePath,
    });

    const data: SimulationTimelineData = {
        config,
        storedPeakRealizedPnl: Number(snap.config?.peakRealizedPnlUsdc ?? 0),
        targets,
        positions: snap.positions,
        tradesFromNov29Before,
        tradesFromT0,
        resolutions,
    };

    const marginalItems = computeMarginalSlippageImpact(data);
    const marginalSummaries = summarizeMarginalByThresholds(marginalItems, thresholds);
    const baselineReplay = runDynamicPortfolioReplay(data, null);
    const dynamicReplays = thresholds.map((t) => runDynamicPortfolioReplay(data, t));

    // Contrôle sensibilité UTC vs Paris pour les rejets slippage
    const nov30UtcStart = new Date("2026-11-30T00:00:00Z").getTime();
    const dec01UtcStart = new Date("2026-12-01T00:00:00Z").getTime();
    const boundaryItems = marginalItems.filter(
        (m) =>
            (m.trade.executedAt >= T_NOV30_START && m.trade.executedAt < nov30UtcStart) ||
            (m.trade.executedAt >= T_DEC01_START && m.trade.executedAt < dec01UtcStart) ||
            (m.trade.executedAt >= T_DEC02_START && m.trade.executedAt < dec01UtcStart + 86400_000)
    );

    console.log("\n=== CALIBRATION BASELINE RÉEL ===");
    console.log(`Calibration mismatches : ${baselineReplay.calibrationMismatches}`);
    console.log(
        `30 Nov (Entrée) : ${baselineReplay.entryByDay["2026-11-30"].tradesFilled} fills, $${baselineReplay.entryByDay["2026-11-30"].investedUsdc.toFixed(2)} investis, Réalisé=${formatSignedUsd(baselineReplay.entryByDay["2026-11-30"].realizedPnlUsdc)}, Latent=${formatSignedUsd(baselineReplay.entryByDay["2026-11-30"].latentPnlUsdc)}, Total=${formatSignedUsd(baselineReplay.entryByDay["2026-11-30"].totalPnlUsdc)}`
    );
    console.log(
        `01 Déc (Entrée) : ${baselineReplay.entryByDay["2026-12-01"].tradesFilled} fills, $${baselineReplay.entryByDay["2026-12-01"].investedUsdc.toFixed(2)} investis, Réalisé=${formatSignedUsd(baselineReplay.entryByDay["2026-12-01"].realizedPnlUsdc)}, Latent=${formatSignedUsd(baselineReplay.entryByDay["2026-12-01"].latentPnlUsdc)}, Total=${formatSignedUsd(baselineReplay.entryByDay["2026-12-01"].totalPnlUsdc)}`
    );
    console.log(
        `30 Nov (Clôture): ${baselineReplay.closeByDay["2026-11-30"].closedCount} clôtures, Réalisé=${formatSignedUsd(baselineReplay.closeByDay["2026-11-30"].realizedPnlUsdc)}`
    );
    console.log(
        `01 Déc (Clôture): ${baselineReplay.closeByDay["2026-12-01"].closedCount} clôtures, Réalisé=${formatSignedUsd(baselineReplay.closeByDay["2026-12-01"].realizedPnlUsdc)}`
    );

    console.log("\n=== VOLET 1 : IMPACT MARGINAL DIRECT (REJETS SLIPPAGE SEULS) ===");
    for (const ms of marginalSummaries) {
        const d30 = ms.byDay["2026-11-30"];
        const d01 = ms.byDay["2026-12-01"];
        console.log(
            `[${ms.label.padEnd(8)}] 30 Nov: ${d30.sizingAcceptedTrades}/${d30.eligibleSlippageTrades} trades ($${d30.totalStakeUsdc.toFixed(2)}, W:${d30.winsCount}/L:${d30.lossesCount}/O:${d30.openCount}) -> Réal ${formatSignedUsd(d30.netRealizedDeltaUsdc)} | Lat ${formatSignedUsd(d30.netLatentDeltaUsdc)} | Net ${formatSignedUsd(d30.netTotalDeltaUsdc)} || 01 Déc: ${d01.sizingAcceptedTrades}/${d01.eligibleSlippageTrades} trades ($${d01.totalStakeUsdc.toFixed(2)}, W:${d01.winsCount}/L:${d01.lossesCount}/O:${d01.openCount}) -> Réal ${formatSignedUsd(d01.netRealizedDeltaUsdc)} | Lat ${formatSignedUsd(d01.netLatentDeltaUsdc)} | Net ${formatSignedUsd(d01.netTotalDeltaUsdc)}`
        );
    }

    console.log("\n=== VOLET 2 : REPLAY DYNAMIQUE DU PORTEFEUILLE (VUE ENTRÉE) ===");
    for (const r of [baselineReplay, ...dynamicReplays]) {
        const d30 = r.entryByDay["2026-11-30"];
        const d01 = r.entryByDay["2026-12-01"];
        const tot = r.totalTwoDaysEntry;
        console.log(
            `[${r.label.padEnd(13)}] 30 Nov: ${d30.tradesFilled} (+${d30.newlyAddedTrades}/-${d30.evictedOrBlockedTrades}) Tot=${formatSignedUsd(d30.totalPnlUsdc)} (R:${formatSignedUsd(d30.realizedPnlUsdc)} L:${formatSignedUsd(d30.latentPnlUsdc)}) | 01 Déc: ${d01.tradesFilled} (+${d01.newlyAddedTrades}/-${d01.evictedOrBlockedTrades}) Tot=${formatSignedUsd(d01.totalPnlUsdc)} (R:${formatSignedUsd(d01.realizedPnlUsdc)} L:${formatSignedUsd(d01.latentPnlUsdc)}) | Cumul 2j=${formatSignedUsd(tot.totalPnlUsdc)}`
        );
    }

    console.log("\n=== VOLET 2 : REPLAY DYNAMIQUE DU PORTEFEUILLE (VUE CLÔTURE COMPTABLE) ===");
    for (const r of [baselineReplay, ...dynamicReplays]) {
        const d30 = r.closeByDay["2026-11-30"];
        const d01 = r.closeByDay["2026-12-01"];
        const tot = r.totalTwoDaysClose;
        console.log(
            `[${r.label.padEnd(13)}] 30 Nov: ${d30.closedCount} clôt. (${formatSignedUsd(d30.realizedPnlUsdc)}) | 01 Déc: ${d01.closedCount} clôt. (${formatSignedUsd(d01.realizedPnlUsdc)}) | Cumul 2j=${formatSignedUsd(tot.realizedPnlUsdc)}`
        );
    }

    const reportJsonPath = join(rootDir, "backups", "slippage-analysis-report.json");
    await Deno.writeTextFile(
        reportJsonPath,
        JSON.stringify(
            {
                generatedAt: new Date().toISOString(),
                timezone: TZ_PARIS,
                boundaryItemsCount: boundaryItems.length,
                boundaryItems: boundaryItems.map((b) => ({
                    atParis: formatParisDateTime(b.trade.executedAt),
                    atUtc: new Date(b.trade.executedAt).toISOString(),
                    market: b.trade.marketQuestion,
                    slippage: b.observedSlippagePct,
                    status: b.resolution.status,
                    totalPnl: b.totalPnlUsdc,
                })),
                baselineReplay,
                dynamicReplays,
                marginalSummaries,
                marginalItems: marginalItems.map((m) => ({
                    tradeId: m.trade.tradeId,
                    atParis: formatParisDateTime(m.trade.executedAt),
                    atUtc: new Date(m.trade.executedAt).toISOString(),
                    dayKey: m.dayKey,
                    targetAlias: m.targetAlias,
                    marketQuestion: m.trade.marketQuestion,
                    outcomeLabel: m.trade.outcomeLabel,
                    targetPrice: m.trade.targetPrice,
                    marketPrice: round2(m.marketPrice * 1000) / 1000,
                    simExecutedPrice: round2(m.simExecutedPrice * 1000) / 1000,
                    observedSlippagePct: m.observedSlippagePct,
                    historicalMaxPct: m.historicalMaxPct,
                    usableCashAtT: m.usableCashAtT,
                    acceptedBySizing: m.acceptedBySizing,
                    secondaryBlockReason: m.secondaryBlockReason,
                    orderUsdc: m.orderUsdc,
                    simShares: m.simShares,
                    simCostUsdc: m.simCostUsdc,
                    resolutionStatus: m.resolution.status,
                    payoutPricePerShare: m.resolution.payoutPricePerShare,
                    currentMarketPrice: m.resolution.currentMarketPrice,
                    resolvedAtParis: m.resolution.resolvedAt
                        ? formatParisDateTime(m.resolution.resolvedAt)
                        : null,
                    realizedPnlUsdc: m.realizedPnlUsdc,
                    latentPnlUsdc: m.latentPnlUsdc,
                    totalPnlUsdc: m.totalPnlUsdc,
                    hasSubsequentWhaleSell: m.hasSubsequentWhaleSell,
                })),
            },
            null,
            2
        )
    );
    console.log(`\n✅ Rapport JSON complet écrit dans : ${reportJsonPath}`);
}

if (import.meta.main) {
    main().catch((err: unknown) => {
        console.error("❌ Erreur fatale:", err);
        Deno.exit(1);
    });
}
