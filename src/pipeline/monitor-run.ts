import 'dotenv/config';

import { analyzeGamesWith } from '../analyzer/analyze';
import { applyHistoricalLowScore, calculateDiscountPercent } from '../analyzer/deal-score';
import { createGameCollector } from '../collectors/collector-factory';
import { GameCollector } from '../collectors/game-collector';
import { filterBlacklistedGames, filterExcludedGenres } from '../config/blacklist';
import { loadAppConfig } from '../config/app-config';
import {
  filterNotifiableGames,
  findDealEntry,
  loadDealHistory,
  reconcileDealHistory,
  saveDealHistory,
  recordDigestExposure,
} from '../config/notification-history-store';
import { getPriceContext } from '../history/price-intelligence';
import { DealHistory, Game, GameAnalysis, MonitorResult } from '../models';
import { matchTitlesToCandidates } from '../matching/title-matcher';
import { buildDailyDigest } from '../notifications/daily-digest-builder';
import { createEmailProvider } from '../notifications/email-factory';
import { EmailProvider } from '../notifications/email-provider';
import { renderDigestEmail } from '../notifications/email-renderer';

export const DEFAULT_MIN_DEAL_SCORE = 70;
export const DEFAULT_DEAL_LIMIT = 100;
export const DEFAULT_MAX_TOTAL_DIGEST_GAMES = 10;

export interface MonitorOptions {
  collectorKind?: string;
  emailProviderKind?: string;
  minDealScore?: number;
  dealLimit?: number;
  maxTotalDigestGames?: number;
  ignoreNotificationHistory?: boolean;
  forceDigestEmail?: boolean;
  dryRun?: boolean;
}

export interface MonitorRunResult {
  result: MonitorResult;
  html: string;
  emailSent: boolean;
}

export interface DigestEmailDecision {
  send: boolean;
  reason: string;
}

export function decideDigestEmail(
  newNotificationCount: number,
  sendEmptyDigest: boolean,
  forceDigestEmail: boolean,
  dryRun: boolean,
): DigestEmailDecision {
  let decision: DigestEmailDecision;
  if (newNotificationCount > 0) {
    decision = { send: true, reason: `${newNotificationCount} new notification(s)` };
  } else if (sendEmptyDigest) {
    decision = { send: true, reason: 'sendEmptyDigest=true' };
  } else if (forceDigestEmail) {
    decision = { send: true, reason: 'forceDigestEmail=true' };
  } else {
    decision = { send: false, reason: 'no new notifications' };
  }
  if (dryRun && decision.send) {
    return { send: true, reason: 'DRY_RUN=true' };
  }
  return decision;
}

export interface ReportingOptions {
  notifyFreeGames: boolean;
  notifyWishlistMatches: boolean;
}

export function isWorthReporting(
  analysis: GameAnalysis,
  minDealScore: number,
  options: ReportingOptions = { notifyFreeGames: true, notifyWishlistMatches: true },
  effectiveScore?: number,
): boolean {
  const isFree = analysis.game.currentPrice === 0;
  // Free games are only surfaced when they match at least one family profile
  // (existing family analysis: age rating within range, no excluded genre). They
  // never need `minDealScore`, but an unmatched free game is not reported.
  const matchesFamily = analysis.familyMatches.some((match) => match.matched);
  const onWishlist = (analysis.wishlistMatch?.matched ?? false) && options.notifyWishlistMatches;
  if (isFree && options.notifyFreeGames && matchesFamily) {
    return true;
  }
  if (onWishlist) {
    return true;
  }
  // The analyzer scores without price history, so the historical-low bonus is
  // applied here (like the digest does) to decide reporting with the same
  // effective score the user finally sees. Falls back to the base score when a
  // caller provides no effective score.
  return (effectiveScore ?? analysis.dealScore.score) >= minDealScore;
}

function isAtHistoricalLow(history: DealHistory, analysis: GameAnalysis): boolean {
  const entry = findDealEntry(history, analysis.game.title);
  if (!entry || !entry.priceHistory || entry.priceHistory.length === 0) {
    return false;
  }
  return getPriceContext(entry.priceHistory, analysis.game.currentPrice).isLowestRecorded ?? false;
}

export function limitDigestGames(analyses: GameAnalysis[], maxTotalDigestGames: number): GameAnalysis[] {
  if (analyses.length <= maxTotalDigestGames) {
    return analyses;
  }
  return [...analyses].sort((a, b) => b.dealScore.score - a.dealScore.score).slice(0, maxTotalDigestGames);
}

export function buildReasons(analysis: GameAnalysis): string[] {
  const reasons = [...analysis.dealScore.reasons];
  const matchedProfiles = analysis.familyMatches
    .filter((match) => match.matched)
    .map((match) => match.profileName);
  if (matchedProfiles.length > 0) {
    reasons.push(`Matches: ${matchedProfiles.join(', ')}`);
  }
  if (analysis.wishlistMatch) {
    reasons.push('On wishlist');
  }
  return reasons;
}

export function dealDiscountPercent(game: Game): number {
  return calculateDiscountPercent(game);
}

export async function runMonitor(options: MonitorOptions = {}): Promise<MonitorRunResult> {
  const startedAt = Date.now();
  const config = loadAppConfig();

  const collectorKind = options.collectorKind ?? config.collector.collectorKind;
  const emailProviderKind = options.emailProviderKind ?? config.preferences.emailProvider;
  const minDealScore = options.minDealScore ?? config.notification.minimumDealScore;
  const dealLimit = options.dealLimit ?? config.collector.dealLimit;
  const maxTotalDigestGames = options.maxTotalDigestGames ?? config.notification.maxTotalDigestGames;
  const cooldownDays = config.notification.notificationCooldownDays;
  const ignoreNotificationHistory =
    options.ignoreNotificationHistory ??
    process.env.IGNORE_NOTIFICATION_HISTORY === 'true';
  const forceDigestEmail = options.forceDigestEmail ?? config.notification.forceDigestEmail;
  const dryRun = options.dryRun ?? false;

  console.log('');
  console.log('Monitor configuration:');
  console.log(`  Collector: ${collectorKind}`);
  console.log(`  Region: ${config.collector.nintendoRegion}`);
  console.log(`  Platform: ${config.collector.platform}`);
  console.log(`  Game catalog: ${config.collector.gameCatalogPath}`);
  console.log(`  Email: ${emailProviderKind}`);
  console.log(`  Minimum score: ${minDealScore}`);
  console.log(`  Cooldown: ${cooldownDays} days`);
  console.log(`  Dry run: ${dryRun ? 'enabled' : 'disabled'}`);
  console.log(`  Force digest email: ${forceDigestEmail ? 'enabled' : 'disabled'}`);
  console.log(`  Test mode: ${ignoreNotificationHistory || forceDigestEmail || dryRun ? 'enabled' : 'disabled'}`);
  if (ignoreNotificationHistory) console.log('    IGNORE_NOTIFICATION_HISTORY is active');

  const collector: GameCollector = createGameCollector(collectorKind, {
    currency: config.collector.dealsCurrency,
    region: config.collector.nintendoRegion,
    platform: config.collector.platform,
    catalogPath: config.collector.gameCatalogPath,
  });
  const games = await collector.collectGames({ limit: dealLimit });
  console.log(`Collected ${games.length} game(s) using \"${collectorKind}\" collector.`);

  // Blacklist filtering: applied right after collection and before analysis so
  // hidden games never reach deal analysis, Best Deals, recommendations,
  // Wishlist Watch, or notification generation. The "games checked" statistic
  // uses the full collection count, so blacklisting does not skew it.
  const checkedCount = games.length;
  const titleFilteredGames = filterBlacklistedGames(games, config.blacklist);
  const analyzedGames = filterExcludedGenres(titleFilteredGames, config.familyProfiles);
  const blacklistedCount = checkedCount - analyzedGames.length;
  if (blacklistedCount > 0) {
    console.log(`Excluded ${blacklistedCount} blacklisted game(s) from analysis.`);
  }

  const profiles = config.familyProfiles;
  const wishlist = config.wishlist;
  console.log(
    `Analyzing against ${profiles.length} family profile(s) and ${wishlist.items.length} wishlist item(s)...`,
  );

  const analyses = analyzeGamesWith(
    analyzedGames,
    profiles,
    wishlist,
    config.notification.defaultWishlistDiscountPercent,
  );

  // The analyzer scores without price history, so to decide reporting with the
  // same effective score the user finally sees we need the historical-low
  // bonus, which is known only once deal history is available. Load and
  // reconcile the history here so the reporting threshold and the digest agree.
  const baseHistory = ignoreNotificationHistory ? { entries: [] } : loadDealHistory();
  const reportingHistory = reconcileDealHistory(
    baseHistory,
    analyzedGames,
    [],
    new Date(),
  );
  const effectiveScoreFor = (analysis: GameAnalysis): number =>
    applyHistoricalLowScore(
      analysis.dealScore,
      isAtHistoricalLow(reportingHistory, analysis),
    ).score;

  const reported = analyses.filter((analysis) =>
    isWorthReporting(analysis, minDealScore, {
      notifyFreeGames: config.notification.notifyFreeGames,
      notifyWishlistMatches: config.notification.notifyWishlistMatches,
    }, effectiveScoreFor(analysis)),
  );

  // Always-on wishlist price tracking: fetch the current price for monitored
  // wishlist games that do NOT resolve to a game already analyzed this run
  // (i.e. full-price ones). The collector reuses prices it already fetched for
  // the run and only requests the missing nsuids, so no duplicate API calls.
  const analyzedTitles = analyses.map((analysis) => analysis.game.title);
  const wishlistResolutions = matchTitlesToCandidates(
    wishlist.items.map((item) => item.gameTitle),
    analyzedTitles,
  );
  const missingWishlistTitles = wishlist.items
    .filter((item, index) => !wishlistResolutions[index].matched)
    .map((item) => item.gameTitle);
  const wishlistGames = await collector.collectWishlistPrices(missingWishlistTitles);
  if (wishlistGames.length > 0) {
    console.log(
      `Checked current prices for ${wishlistGames.length} wishlist game(s) outside the deal results.`,
    );
  }

  console.log(
    `${reported.length} of ${analyses.length} game(s) meet the reporting threshold (score >= ${minDealScore}, free matching a family, or on wishlist):`,
  );
  for (const analysis of reported) {
    console.log(`  - ${analysis.game.title} (score ${analysis.dealScore.score})`);
  }

  // Cooldowns must use the sale-cycle-reconciled state. Filtering against the
  // raw file can let reconciliation clear lastNotified and then persist that
  // cleared state when no notification is selected.
  const history = reportingHistory;
  let notifiable: GameAnalysis[] = reported;
  let skippedByCooldown = 0;
  let skippedByCooldownAnalyses: GameAnalysis[] = [];
  if (ignoreNotificationHistory) {
    console.log('Test mode: notification history ignored (IGNORE_NOTIFICATION_HISTORY=true).');
  } else {
    notifiable = filterNotifiableGames(reported, history, cooldownDays);
    skippedByCooldown = reported.length - notifiable.length;
    skippedByCooldownAnalyses = reported.filter((analysis) => !notifiable.includes(analysis));
    if (skippedByCooldown > 0) {
      console.log(
        `${skippedByCooldown} game(s) already notified within the last ${cooldownDays} day(s) (notificationCooldownDays), skipping.`,
      );
    }
  }

  const toEmail = limitDigestGames(notifiable, maxTotalDigestGames);
  const capped = notifiable.length - toEmail.length;
  if (capped > 0) {
    console.log(
      `Report capped to top ${toEmail.length} game(s) by score (maxTotalDigestGames=${maxTotalDigestGames}), dropping ${capped}.`,
    );
  }

  const updatedHistory = reconcileDealHistory(
    history,
    analyzedGames,
    toEmail.map((analysis) => analysis.game),
    new Date(),
  );

  const skippedByScoreAnalyses = analyses.filter((analysis) => !reported.includes(analysis));

  const result: MonitorResult = {
    generatedAt: new Date().toISOString(),
    collector: collectorKind,
    currency: config.collector.dealsCurrency,
    minDealScore,
    defaultWishlistDiscountPercent: config.notification.defaultWishlistDiscountPercent,
    executionTimeMs: Date.now() - startedAt,
    analyzedCount: checkedCount,
    potentialMatchCount: reported.length,
    reportedCount: toEmail.length,
    skippedByCooldownCount: skippedByCooldown,
    analyses,
    reportedAnalyses: toEmail,
    skippedByCooldownAnalyses,
    skippedByScoreAnalyses,
    dealHistory: updatedHistory,
    wishlist: config.wishlist,
    monitoredTitles: collector.monitoredTitles(),
    wishlistGames,
  };

  const digest = buildDailyDigest(result, {
    maxBestDeals: config.notification.dailyDigest.maxBestDeals,
    maxWishlistAlerts: config.notification.dailyDigest.maxWishlistAlerts,
    maxHistoricalLows: config.notification.dailyDigest.maxHistoricalLows,
    showStatistics: config.notification.dailyDigest.showStatistics,
    showPriceWatch: config.notification.dailyDigest.showPriceWatch,
    recommendedFamilyGamesLimit: config.notification.dailyDigest.recommendedFamilyGamesLimit,
    blacklist: config.blacklist,
    excludedGenres: config.familyProfiles.flatMap((profile) => profile.excludedGenres),
  });
  const html = renderDigestEmail(digest);

  const decision = decideDigestEmail(
    toEmail.length,
    config.notification.sendEmptyDigest,
    forceDigestEmail,
    dryRun,
  );
  const emailSent = decision.send && !dryRun;
  if (emailSent) {
    const provider: EmailProvider = createEmailProvider(emailProviderKind, {
      emailTo: config.preferences.emailTo,
    });
    await provider.sendEmail({
      subject: `🎮 Nintendo Switch Daily Digest — ${toEmail.length} game(s) worth checking`,
      html,
    });
  } else if (decision.send && dryRun) {
    console.log('DRY_RUN: digest rendered but email delivery is suppressed (no email sent).');
  } else if (!decision.send) {
    console.log(`Digest skipped: ${decision.reason}.`);
  }

  // Exposure is deliberately recorded after successful delivery, and from
  // rendered digest sections rather than from collected/analyzed games.
  const deliveredHistory = emailSent
    ? recordDigestExposure(updatedHistory, {
        'Best Deals': digest.bestDeals.map((item) => item.title),
        'Historical Lows': digest.historicalLows.map((item) => item.title),
        'Still On Sale': digest.stillOnSale.map((item) => item.title),
        'Wishlist Watch': digest.wishlistWatch.map((item) => item.title),
        Recommendations: digest.recommendations.map((item) => item.title),
      }, new Date(result.generatedAt))
    : updatedHistory;

  // A forced email is still a real delivered digest. Persist its notification
  // and exposure state so a following Actions execution honors cooldowns.
  if (!ignoreNotificationHistory && !dryRun) {
    saveDealHistory(deliveredHistory);
    console.log(`Recorded deal history (${deliveredHistory.entries.length} game(s) tracked).`);
  }

  console.log('');
  console.log('Monitor summary:');
  console.log(`  Potential matches: ${reported.length}`);
  console.log(`  New notifications: ${toEmail.length}`);
  console.log(`  Skipped cooldown: ${skippedByCooldown}`);
  console.log(
    `  Email: ${
      emailSent
        ? `sent (${decision.reason})`
        : decision.send
          ? `not sent (${decision.reason})`
          : `skipped (${decision.reason})`
    }`,
  );

  return { result, html, emailSent };
}

/**
 * Parses one-time execution-mode flags from the command line
 * (`npm run monitor -- --dry-run` / `--force-email`). These are run-scoped
 * overrides only: they take precedence over the persisted `forceDigestEmail`
 * notification setting in `data/settings.json` and are never read from `.env`.
 */
export function resolveRunFlags(argv: string[]): Pick<MonitorOptions, 'dryRun' | 'forceDigestEmail'> {
  return {
    dryRun: argv.includes('--dry-run'),
    // Leave `forceDigestEmail` unset (undefined) when `--force-email` is NOT
    // passed, so `runMonitor` falls back to the persisted `forceDigestEmail`
    // setting in `data/settings.json`. Returning `false` here would otherwise
    // mask the configured value on every plain `npm run monitor`.
    forceDigestEmail: argv.includes('--force-email') ? true : undefined,
  };
}

if (require.main === module) {
  const flags = resolveRunFlags(process.argv.slice(2));
  runMonitor(flags)
    .then(() => {
      console.log('\nMonitor run complete.');
    })
    .catch((error: unknown) => {
      console.error('Monitor run failed:', error);
      process.exitCode = 1;
    });
}
