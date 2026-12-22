import type {
  EnvironmentId,
  ServerProvider,
  ServerProviderUsageWindow,
  UsageProviderKind,
} from "@t3tools/contracts";
import { formatCount, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import {
  formatResetsIn,
  resetCreditChoices,
} from "@t3tools/shared/usageLimitsCopy";
import {
  remainingPercent,
  usageLimitDisplayPercent,
} from "@t3tools/shared/usageLimits";
import { T, useGT, useLocale, useMessages } from "gt-react";
import {
  CoinsIcon,
  ExternalLinkIcon,
  TicketIcon,
  ZapIcon,
} from "lucide-react";
import { useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import type { environmentPresentations } from "../../state/presentation";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { AccountChip } from "./UsageLimitsPooled";
import { ResetCreditDialog, barColor, useResetCredit } from "./UsageLimits";
import { PROVIDER_PRESENTATION } from "./usageProviders";
import type { MergedUsage } from "@t3tools/shared/usageMerge";

type PresentationsWithProviders = typeof environmentPresentations.presentationsWithProvidersAtom.Type;

interface UsageCreditsSectionProps {
  readonly presentations: PresentationsWithProviders;
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly merged: MergedUsage;
  readonly now: number;
}

interface CreditAccountEntry {
  readonly environmentId: EnvironmentId;
  readonly provider: ServerProvider;
  readonly totalTokens: number;
  readonly costUsd: number;
  readonly sessions: number;
  readonly isCreditBased: boolean;
  readonly creditWindows: readonly ServerProviderUsageWindow[];
}

function isCreditWindow(window: ServerProviderUsageWindow): boolean {
  const text = `${window.id} ${window.label}`.toLowerCase();
  return (
    text.includes("credit") ||
    text.includes("balance") ||
    window.id === "individual" ||
    window.kind === "other"
  );
}

function isCreditBasedProvider(provider: ServerProvider): boolean {
  if (provider.usageLimits?.resetCredits !== undefined) return true;
  if (provider.usageLimits?.windows.some(isCreditWindow)) return true;
  if (provider.usageLimits?.zeroSpendCap) return true;
  if (provider.auth?.type?.toLowerCase().includes("credit")) return true;
  return false;
}

export function UsageCreditsSection({
  presentations,
  selectedEnvironmentIds,
  hiddenProviders,
  merged,
  now,
}: UsageCreditsSectionProps) {
  const gt = useGT();
  const locale = useLocale();

  const hiddenDrivers = new Set<ServerProvider["driver"]>(
    [...hiddenProviders].map((provider) => PROVIDER_PRESENTATION[provider]?.driverKind),
  );

  const rawEntries: CreditAccountEntry[] = [];
  for (const [environmentId, presentation] of presentations) {
    if (selectedEnvironmentIds !== null && !selectedEnvironmentIds.has(environmentId)) {
      continue;
    }
    const config = presentation.serverConfig;
    if (!config) continue;

    for (const provider of config.providers) {
      if (hiddenDrivers.has(provider.driver)) continue;

      const providerEntry = Object.entries(PROVIDER_PRESENTATION).find(
        ([, p]) => p.driverKind === provider.driver,
      );
      const usageKind = providerEntry?.[0] as UsageProviderKind | undefined;

      const totals = merged.providers.find((entry) => entry.provider === usageKind);
      const creditWindows = provider.usageLimits?.windows.filter(isCreditWindow) ?? [];
      const creditBased = isCreditBasedProvider(provider);

      rawEntries.push({
        environmentId,
        provider,
        totalTokens: totals?.totalTokens ?? 0,
        costUsd: totals?.costUsd ?? 0,
        sessions: totals?.sessions ?? 0,
        isCreditBased: creditBased,
        creditWindows,
      });
    }
  }

  // Filter to credit-based providers; fallback to all added providers if none explicitly report credit limits
  const creditOnlyEntries = rawEntries.filter((entry) => entry.isCreditBased);
  const targetEntries = creditOnlyEntries.length > 0 ? creditOnlyEntries : rawEntries;

  // Sắp xếp: provider sử dụng nhiều nhất nằm trên đầu (highest usage on top)
  const sortedEntries = targetEntries.toSorted((left, right) => {
    const leftUsage = left.totalTokens > 0 ? left.totalTokens : left.costUsd * 1_000_000;
    const rightUsage = right.totalTokens > 0 ? right.totalTokens : right.costUsd * 1_000_000;
    if (rightUsage !== leftUsage) return rightUsage - leftUsage;
    return right.sessions - left.sessions;
  });

  const totalBankedCredits = sortedEntries.reduce(
    (sum, entry) => sum + (entry.provider.usageLimits?.resetCredits?.availableCount ?? 0),
    0,
  );
  const topConsumer = sortedEntries[0]?.totalTokens ? sortedEntries[0] : null;

  if (sortedEntries.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center rounded-xl border border-dashed py-12 text-center text-sm text-muted-foreground">
        <CoinsIcon className="mb-3 size-8 opacity-50" />
        <p className="font-medium text-foreground">
          <T>No credit-based providers configured</T>
        </p>
        <p className="mt-1 max-w-md text-xs">
          <T>Connect or configure a provider with credit-based allowance or reset credits (such as Codex, Claude, Grok, or Kiro).</T>
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      {/* Top summary cards */}
      <div className="grid gap-4 sm:grid-cols-3">
        <div className="flex flex-col gap-1 rounded-xl border p-4">
          <span className="text-xs text-muted-foreground font-medium">
            <T>Credit Providers</T>
          </span>
          <span className="text-2xl font-semibold tabular-nums text-foreground">
            {sortedEntries.length}
          </span>
          <span className="text-2xs text-muted-foreground">
            {creditOnlyEntries.length > 0
              ? gt`Active credit reporting`
              : gt`Configured providers`}
          </span>
        </div>

        <div className="flex flex-col gap-1 rounded-xl border p-4">
          <span className="text-xs text-muted-foreground font-medium">
            <T>Top Consumer</T>
          </span>
          <span className="truncate text-2xl font-semibold text-foreground">
            {topConsumer
              ? topConsumer.provider.displayName ?? topConsumer.provider.driver
              : "-"}
          </span>
          <span className="text-2xs text-muted-foreground tabular-nums">
            {topConsumer
              ? gt`${formatTokens(topConsumer.totalTokens, locale)} used`
              : gt`No usage recorded`}
          </span>
        </div>

        <div className="flex flex-col gap-1 rounded-xl border p-4">
          <span className="text-xs text-muted-foreground font-medium">
            <T>Banked Reset Credits</T>
          </span>
          <span className="text-2xl font-semibold tabular-nums text-foreground">
            {totalBankedCredits}
          </span>
          <span className="text-2xs text-muted-foreground">
            <T>Available across accounts</T>
          </span>
        </div>
      </div>

      {/* Provider cards ranked by usage */}
      <div className="flex flex-col gap-4">
        {sortedEntries.map((entry, index) => (
          <CreditProviderCard
            key={`${entry.environmentId}:${entry.provider.instanceId}`}
            entry={entry}
            rank={index + 1}
            now={now}
          />
        ))}
      </div>
    </div>
  );
}

function CreditProviderCard({
  entry,
  rank,
  now,
}: {
  readonly entry: CreditAccountEntry;
  readonly rank: number;
  readonly now: number;
}) {
  const { environmentId, provider, totalTokens, costUsd, sessions, creditWindows } = entry;
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);

  const resetCredits = provider.usageLimits?.resetCredits;
  const redeem = useResetCredit(environmentId);
  const [confirmingChoice, setConfirmingChoice] = useState<ReturnType<typeof resetCreditChoices>[number] | null>(null);

  const displayName = provider.displayName?.trim() || String(provider.driver);
  const planLabel = provider.auth.label || (entry.isCreditBased ? "Credit-based" : undefined);
  const externalUsage = provider.usageLimits?.externalUsage;

  const choices =
    resetCredits && provider.instanceId
      ? resetCreditChoices(resetCredits, { instanceId: provider.instanceId }, now, true, m)
      : [];

  return (
    <section className="flex flex-col gap-4 rounded-xl border p-4 transition-colors hover:border-foreground/20 sm:p-5">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <ProviderInstanceIcon
            driverKind={provider.driver}
            displayName={displayName}
            accentColor={provider.accentColor}
            className="size-6 shrink-0"
          />
          <div className="flex min-w-0 flex-wrap items-baseline gap-2">
            <h3 className="truncate text-base font-semibold text-foreground">
              {displayName}
            </h3>
            <span className="text-xs text-muted-foreground font-mono">
              [{provider.instanceId}]
            </span>
            {rank === 1 && totalTokens > 0 ? (
              <Badge variant="default" className="gap-1 font-semibold">
                <ZapIcon className="size-3" />
                <T>#1 Most Used</T>
              </Badge>
            ) : (
              <Badge variant="outline" className="tabular-nums">
                #{rank}
              </Badge>
            )}
            {planLabel ? (
              <Badge variant="secondary" className="truncate">
                {planLabel}
              </Badge>
            ) : null}
          </div>
        </div>

        {provider.auth.email ? (
          <div className="flex shrink-0 items-center gap-2">
            <AccountChip email={provider.auth.email} />
            <span className="text-xs text-muted-foreground">{provider.auth.email}</span>
          </div>
        ) : null}
      </div>

      {/* Usage Telemetry */}
      <div className="grid grid-cols-3 gap-2 rounded-lg bg-muted/40 p-3 sm:gap-4">
        <div className="flex flex-col gap-0.5">
          <span className="text-2xs text-muted-foreground uppercase font-medium">
            <T>Tokens</T>
          </span>
          <span className="text-sm font-medium tabular-nums text-foreground sm:text-base">
            {formatTokens(totalTokens, locale)}
          </span>
        </div>
        <div className="flex flex-col gap-0.5">
          <span className="text-2xs text-muted-foreground uppercase font-medium">
            <T>Estimated Cost</T>
          </span>
          <span className="text-sm font-medium tabular-nums text-foreground sm:text-base">
            {formatUsd(costUsd, locale)}
          </span>
        </div>
        <div className="flex flex-col gap-0.5">
          <span className="text-2xs text-muted-foreground uppercase font-medium">
            <T>Sessions</T>
          </span>
          <span className="text-sm font-medium tabular-nums text-foreground sm:text-base">
            {formatCount(sessions, locale)}
          </span>
        </div>
      </div>

      {/* Credit Limits Progress Bars */}
      {creditWindows.length > 0 ? (
        <div className="space-y-3 pt-1">
          {creditWindows.map((window) => {
            const remaining = remainingPercent(window);
            const displayPercent = usageLimitDisplayPercent(remaining, showUsed);
            const resetsIn = formatResetsIn(window, now, m);
            const color = barColor(provider.driver);

            return (
              <div key={window.id} className="space-y-1.5">
                <div className="flex items-center justify-between gap-3 text-xs">
                  <span className="font-medium text-foreground">{window.label}</span>
                  <span className="tabular-nums text-muted-foreground">
                    {showUsed
                      ? gt`${displayPercent}% used`
                      : gt`${remaining}% left`}
                    {resetsIn ? ` · ${resetsIn}` : ""}
                  </span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                  <div
                    className="h-full rounded-full transition-all duration-300"
                    style={{
                      width: `${displayPercent}%`,
                      backgroundColor: color,
                    }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {/* Banked Reset Credits */}
      {resetCredits && resetCredits.availableCount > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed p-3">
          <div className="flex items-center gap-2">
            <TicketIcon className="size-4 text-primary" />
            <span className="text-xs font-medium tabular-nums text-foreground">
              {gt`${resetCredits.availableCount} reset credit banked`}
            </span>
          </div>
          {choices.map((choice) => (
            <div key={choice.key} className="flex items-center gap-2">
              <Button
                size="xs"
                variant="outline"
                disabled={redeem.busy || !redeem.canManageProviders}
                onClick={() => setConfirmingChoice(choice)}
              >
                {redeem.busy ? gt`Using…` : choice.actionLabel}
              </Button>
            </div>
          ))}
        </div>
      ) : null}

      {/* External billing / usage link */}
      {externalUsage ? (
        <div className="flex items-center justify-end pt-1">
          <Button variant="ghost" size="xs" asChild>
            <a href={externalUsage.url} target="_blank" rel="noreferrer" className="gap-1.5">
              <ExternalLinkIcon className="size-3" />
              <span>{externalUsage.label}</span>
            </a>
          </Button>
        </div>
      ) : null}

      <ResetCreditDialog
        open={confirmingChoice !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmingChoice(null);
        }}
        choice={confirmingChoice}
        onConfirm={() => {
          if (confirmingChoice) {
            redeem.confirm(confirmingChoice);
            setConfirmingChoice(null);
          }
        }}
        disabled={!redeem.canManageProviders}
      />
    </section>
  );
}
