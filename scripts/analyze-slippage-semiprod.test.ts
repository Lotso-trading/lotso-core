import { assertAlmostEquals, assertEquals } from "jsr:@std/assert@1";
import {
    buildTargetMap,
    computeMarginalSlippageImpact,
    normalizeRiskConfig,
    parseSlippageRejectionReason,
    type RawPositionDoc,
    type RawTradeDoc,
    reconstructMarketPriceFromFilledBuy,
    reconstructPriceFromRejection,
    runDynamicPortfolioReplay,
    type SimulationTimelineData,
    summarizeMarginalByThresholds,
    T_DEC01_START,
    T_NOV30_START,
} from "./analyze-slippage-semiprod.ts";

Deno.test("parseSlippageRejectionReason extrait slippage observé et max historique", () => {
    const buy = parseSlippageRejectionReason("SLIPPAGE_EXCESSIF (Slippage: +6.90% > Max: +3.00%)");
    assertEquals(buy, { observedSlippagePct: 6.9, configuredMaxPct: 3.0 });

    const sell = parseSlippageRejectionReason(
        "SLIPPAGE_VENTE_EXCESSIF (Slippage: -4.25% > Max: 2.00%)"
    );
    assertEquals(sell, { observedSlippagePct: -4.25, configuredMaxPct: 2.0 });

    assertEquals(
        parseSlippageRejectionReason("SOLDE_INSUFFISANT : Capital alloué au bot atteint"),
        null
    );
});

Deno.test("reconstruction des prix carnet et exécution dry-run", () => {
    const rej = reconstructPriceFromRejection(0.5, 4.0);
    assertAlmostEquals(rej.marketPrice, 0.52, 1e-9);
    assertAlmostEquals(rej.simExecutedPrice, 0.52 * 1.002, 1e-9);
    assertAlmostEquals(rej.marketSlippagePct, 4.0, 1e-6);

    const capped = reconstructPriceFromRejection(0.95, 6.0);
    assertEquals(capped.simExecutedPrice, 0.99);

    const filled = reconstructMarketPriceFromFilledBuy(0.5, 0.51 * 1.002);
    assertAlmostEquals(filled.marketPrice, 0.51, 1e-9);
    assertAlmostEquals(filled.marketSlippagePct, 2.0, 1e-6);
});

Deno.test("simulation marginale et replay dynamique avec contrainte de trésorerie", () => {
    const config = normalizeRiskConfig({
        balancePercentPerTrade: 0.1,
        maxSlippagePercent: 3.0,
        maxCapPerTradeUsdc: 50,
        maxExposurePerMarketUsdc: 150,
        maxExposurePerTargetUsdc: 300,
        minCashReserveUsdc: 1,
        minTradeSizeUsdc: 2,
        minPrice: 0.05,
        maxPrice: 0.9,
        dryRun: true,
        simulatedBalanceUsdc: 100,
        maxAllocatedCapitalUsdc: 100,
        profitReinvestmentPercent: 50,
        isBotRunning: true,
        peakRealizedPnlUsdc: 0,
    });

    const targets = buildTargetMap([
        {
            address: "0xtarget1",
            alias: "WhaleOne",
            enabled: true,
            weightMultiplier: 1,
        },
    ]);

    const t1 = T_NOV30_START + 60_000; // Rejet slippage +4.5% (WIN résolu à t1 + 10min)
    const t2 = T_NOV30_START + 120_000; // Filled réel à +1.0% (LOSS)
    const t3 = T_DEC01_START + 60_000; // Rejet slippage +8.0% (LOSS résolu le 1er déc.)

    const cond1 = "0xcond1";
    const cond2 = "0xcond2";
    const cond3 = "0xcond3";

    const trades: RawTradeDoc[] = [
        {
            tradeId: "rej_1",
            detectedTradeId: "det_1",
            targetAddress: "0xtarget1",
            conditionId: cond1,
            assetAddress: "1001",
            marketQuestion: "Match A",
            outcomeLabel: "Yes",
            side: "BUY",
            targetPrice: 0.4,
            executedPrice: 0.4,
            slippagePercent: 0,
            shares: 0,
            costUsdc: 0,
            status: "REJECTED",
            rejectionReason: "SLIPPAGE_EXCESSIF (Slippage: +4.50% > Max: +3.00%)",
            isDryRun: true,
            executedAt: t1,
        },
        {
            tradeId: "fill_2",
            detectedTradeId: "det_2",
            targetAddress: "0xtarget1",
            conditionId: cond2,
            assetAddress: "1002",
            marketQuestion: "Match B",
            outcomeLabel: "Yes",
            side: "BUY",
            targetPrice: 0.5,
            executedPrice: 0.50601,
            slippagePercent: 1.202,
            shares: 19.76,
            costUsdc: 10.0,
            status: "FILLED",
            isDryRun: true,
            executedAt: t2,
        },
        {
            tradeId: "rej_3",
            detectedTradeId: "det_3",
            targetAddress: "0xtarget1",
            conditionId: cond3,
            assetAddress: "1003",
            marketQuestion: "Match C",
            outcomeLabel: "Yes",
            side: "BUY",
            targetPrice: 0.5,
            executedPrice: 0.5,
            slippagePercent: 0,
            shares: 0,
            costUsdc: 0,
            status: "REJECTED",
            rejectionReason: "SLIPPAGE_EXCESSIF (Slippage: +8.00% > Max: +3.00%)",
            isDryRun: true,
            executedAt: t3,
        },
    ];

    const positions: RawPositionDoc[] = [
        {
            positionId: "pos_2",
            conditionId: cond2,
            assetAddress: "1002",
            marketSlug: "match-b",
            marketQuestion: "Match B",
            outcomeLabel: "Yes",
            status: "CLOSED",
            closeReason: "RESOLVED_LOSS",
            settledPayoutUsdc: 0,
            realizedPnlUsdc: -10.0,
            totalShares: 19.76,
            avgEntryPrice: 0.50601,
            totalInvestedUsdc: 10.0,
            targetAddress: "0xtarget1",
            openedAt: t2,
            closedAt: t2 + 600_000,
            updatedAt: t2 + 600_000,
        },
    ];

    const resolutions = new Map([
        [
            `${cond1}::1001`,
            {
                key: `${cond1}::1001`,
                conditionId: cond1,
                assetAddress: "1001",
                outcomeLabel: "Yes",
                status: "RESOLVED_WIN" as const,
                payoutPricePerShare: 1.0,
                currentMarketPrice: 1.0,
                resolvedAt: t1 + 600_000,
                source: "CLOB_GAMMA" as const,
            },
        ],
        [
            `${cond2}::1002`,
            {
                key: `${cond2}::1002`,
                conditionId: cond2,
                assetAddress: "1002",
                outcomeLabel: "Yes",
                status: "RESOLVED_LOSS" as const,
                payoutPricePerShare: 0.0,
                currentMarketPrice: 0.0,
                resolvedAt: t2 + 600_000,
                source: "DB_POSITION" as const,
            },
        ],
        [
            `${cond3}::1003`,
            {
                key: `${cond3}::1003`,
                conditionId: cond3,
                assetAddress: "1003",
                outcomeLabel: "Yes",
                status: "RESOLVED_LOSS" as const,
                payoutPricePerShare: 0.0,
                currentMarketPrice: 0.0,
                resolvedAt: t3 + 600_000,
                source: "CLOB_GAMMA" as const,
            },
        ],
    ]);

    const data: SimulationTimelineData = {
        config,
        storedPeakRealizedPnl: 0,
        targets,
        positions,
        tradesFromNov29Before: [],
        tradesFromT0: trades,
        resolutions,
    };

    // Marginal
    const marginal = computeMarginalSlippageImpact(data);
    assertEquals(marginal.length, 2);
    assertEquals(marginal[0]?.dayKey, "2026-11-30");
    assertEquals(marginal[0]?.orderUsdc, 10);
    // 10 / (0.4 * 1.045 * 1.002 = 0.418836) = 23.87 shares -> cost 10.00, payout 23.87, pnl +13.87
    assertAlmostEquals(marginal[0]?.realizedPnlUsdc ?? 0, 13.87, 0.05);

    const summaries = summarizeMarginalByThresholds(marginal, [3, 5, 10]);
    assertEquals(summaries[0]?.byDay["2026-11-30"].eligibleSlippageTrades, 0);
    assertEquals(summaries[1]?.byDay["2026-11-30"].eligibleSlippageTrades, 1);
    assertEquals(summaries[1]?.byDay["2026-12-01"].eligibleSlippageTrades, 0);
    assertEquals(summaries[2]?.byDay["2026-12-01"].eligibleSlippageTrades, 1);

    // Calibration baseline
    const base = runDynamicPortfolioReplay(data, null);
    assertEquals(base.calibrationMismatches, 0);
    assertEquals(base.entryByDay["2026-11-30"].tradesFilled, 1);
    assertEquals(base.entryByDay["2026-11-30"].realizedPnlUsdc, -10.0);

    // Seuil 5% -> ajoute rej_1 (gagnant +13.87), réduit fill_2 à 9.00 USDC (10% des 90 restants)
    const sim5 = runDynamicPortfolioReplay(data, 5);
    assertEquals(sim5.entryByDay["2026-11-30"].tradesFilled, 2);
    assertEquals(sim5.entryByDay["2026-11-30"].newlyAddedTrades, 1);
    assertEquals(sim5.entryByDay["2026-12-01"].newlyAddedTrades, 0);
    assertEquals(
        sim5.entryByDay["2026-11-30"].realizedPnlUsdc >
            base.entryByDay["2026-11-30"].realizedPnlUsdc,
        true
    );

    // Seuil 10% -> ajoute aussi rej_3 (perdant le 1er déc.)
    const sim10 = runDynamicPortfolioReplay(data, 10);
    assertEquals(sim10.entryByDay["2026-12-01"].newlyAddedTrades, 1);
    assertEquals(sim10.entryByDay["2026-12-01"].realizedPnlUsdc < 0, true);
});
