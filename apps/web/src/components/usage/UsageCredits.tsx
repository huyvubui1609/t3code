import type {
  EnvironmentId,
  ServerProvider,
  ServerProviderUsageWindow,
  UsageProviderKind,
} from "@t3tools/contracts";
import {
  formatResetsIn,
  resetCreditChoices,
} from "@t3tools/shared/usageLimitsCopy";
import {
  remainingPercent,
  usageLimitDisplayPercent,
} from "@t3tools/shared/usageLimits";
import { T, useGT, useMessages } from "gt-react";
import {
  CoinsIcon,
  ExternalLinkIcon,
  TicketIcon,
} from "lucide-react";
import { useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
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
  readonly creditWindows: readonly ServerProviderUsageWindow[];
}

function isCreditWindow(window: ServerProviderUsageWindow): boolean {
  if (window.unit !== undefined && window.unit.length > 0) return true;
  if (window.totalCount !== undefined && window.totalCount > 0) return true;
  const text = `${window.id} ${window.label}`.toLowerCase();
  return (
    text.includes("credit") ||
    text.includes("aic") ||
    text.includes("balance") ||
    window.id === "individual"
  );
}

function isCreditBasedProvider(provider: ServerProvider): boolean {
  if (!provider.enabled) return false;
  if (provider.auth.status !== "authenticated") return false;
  const driver = (provider.driver || "").toLowerCase();
  if (driver === "kiro") return true;
  if (driver.includes("copilot") && (provider.usageLimits?.windows.length ?? 0) > 0) return true;
  if (provider.usageLimits?.resetCredits !== undefined) return true;
  if (provider.usageLimits?.windows.some(isCreditWindow)) return true;
  return false;
}

function formatCreditAmount(value: number): string {
  if (Number.isInteger(value)) return String(value);
  return value.toFixed(2).replace(/\.?0+$/, "");
}

export function UsageCreditsSection({
  presentations,
  selectedEnvironmentIds,
  hiddenProviders,
  now,
}: UsageCreditsSectionProps) {
  const gt = useGT();

  const hiddenDrivers = new Set<ServerProvider["driver"]>(
    [...hiddenProviders].map((provider) => PROVIDER_PRESENTATION[provider]?.driverKind),
  );

  const entries: CreditAccountEntry[] = [];
  for (const [environmentId, presentation] of presentations) {
    if (selectedEnvironmentIds !== null && !selectedEnvironmentIds.has(environmentId)) {
      continue;
    }
    const config = presentation.serverConfig;
    if (!config) continue;

    for (const provider of config.providers) {
      if (hiddenDrivers.has(provider.driver)) continue;
      if (!isCreditBasedProvider(provider)) continue;

      const creditWindows = provider.usageLimits?.windows.filter(isCreditWindow) ?? [];
      entries.push({
        environmentId,
        provider,
        creditWindows,
      });
    }
  }

  // Sắp xếp: provider có tên hoặc instanceId cố định
  const sortedEntries = entries.toSorted((left, right) => {
    const leftName = left.provider.displayName || left.provider.instanceId || "";
    const rightName = right.provider.displayName || right.provider.instanceId || "";
    return leftName.localeCompare(rightName, undefined, { numeric: true });
  });

  const totalBankedCredits = sortedEntries.reduce(
    (sum, entry) => sum + (entry.provider.usageLimits?.resetCredits?.availableCount ?? 0),
    0,
  );

  // Aggregate pool credit totals by unit
  const poolTotals = new Map<string, { used: number; total: number }>();
  for (const entry of sortedEntries) {
    for (const win of entry.creditWindows) {
      const unit = win.unit || "Credits";
      if (typeof win.totalCount === "number" && win.totalCount > 0) {
        const current = poolTotals.get(unit) ?? { used: 0, total: 0 };
        const used =
          typeof win.usedCount === "number"
            ? win.usedCount
            : ((win.usedPercent ?? 0) / 100) * win.totalCount;
        current.used += used;
        current.total += win.totalCount;
        poolTotals.set(unit, current);
      }
    }
  }

  if (sortedEntries.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center rounded-xl border border-dashed py-12 text-center text-sm text-muted-foreground">
        <CoinsIcon className="mb-3 size-8 opacity-50" />
        <p className="font-medium text-foreground">
          <T>No credit-based providers configured</T>
        </p>
        <p className="mt-1 max-w-md text-xs">
          <T>Connect or configure an AI credit-based provider (such as Kiro or GitHub Copilot) to view credit balance and limits.</T>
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
            <T>Credit Accounts</T>
          </span>
          <span className="text-2xl font-semibold tabular-nums text-foreground">
            {sortedEntries.length}
          </span>
          <span className="text-2xs text-muted-foreground">
            {gt`Configured credit providers`}
          </span>
        </div>

        {Array.from(poolTotals.entries()).map(([unit, { used, total }]) => {
          const remaining = Math.max(0, total - used);
          return (
            <div key={unit} className="flex flex-col gap-1 rounded-xl border p-4">
              <span className="text-xs text-muted-foreground font-medium">
                {gt`Total Pool (${unit})`}
              </span>
              <span className="truncate text-2xl font-semibold tabular-nums text-foreground">
                {formatCreditAmount(remaining)} / {formatCreditAmount(total)}
              </span>
              <span className="text-2xs text-muted-foreground tabular-nums">
                {gt`${formatCreditAmount(remaining)} ${unit} remaining (${Math.round((remaining / total) * 100)}% left)`}
              </span>
            </div>
          );
        })}

        {totalBankedCredits > 0 ? (
          <div className="flex flex-col gap-1 rounded-xl border p-4">
            <span className="text-xs text-muted-foreground font-medium">
              <T>Banked Reset Credits</T>
            </span>
            <span className="text-2xl font-semibold tabular-nums text-foreground">
              {totalBankedCredits}
            </span>
            <span className="text-2xs text-muted-foreground">
              <T>Available fast-reset tokens</T>
            </span>
          </div>
        ) : null}
      </div>

      {/* Provider cards rendered in limits-pooled style */}
      <div className="flex flex-col gap-4">
        {sortedEntries.map((entry) => (
          <CreditProviderCard
            key={`${entry.environmentId}:${entry.provider.instanceId}`}
            entry={entry}
            now={now}
          />
        ))}
      </div>
    </div>
  );
}

function CreditProviderCard({
  entry,
  now,
}: {
  readonly entry: CreditAccountEntry;
  readonly now: number;
}) {
  const { environmentId, provider, creditWindows } = entry;
  const gt = useGT();
  const m = useMessages();
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);

  const resetCredits = provider.usageLimits?.resetCredits;
  const redeem = useResetCredit(environmentId);
  const [confirmingChoice, setConfirmingChoice] = useState<ReturnType<typeof resetCreditChoices>[number] | null>(null);

  const displayName = provider.displayName?.trim() || String(provider.driver);
  const planLabel = provider.auth.label || provider.usageLimits?.plan;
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

      {/* Credit Windows Quota Bars */}
      {creditWindows.length > 0 ? (
        <div className="space-y-3 pt-1">
          {creditWindows.map((window) => {
            const remaining = remainingPercent(window);
            const displayPercent = usageLimitDisplayPercent(remaining, showUsed);
            const resetsIn = formatResetsIn(window, now, m);
            const color = barColor(provider.driver);

            const hasCounts =
              typeof window.totalCount === "number" && window.totalCount > 0;
            const total = window.totalCount ?? 0;
            const used =
              typeof window.usedCount === "number"
                ? window.usedCount
                : ((window.usedPercent ?? 0) / 100) * total;
            const left = Math.max(0, Math.round((total - used) * 100) / 100);
            const unit = window.unit || "Credits";

            let readoutText: string;
            if (hasCounts) {
              if (showUsed) {
                readoutText = `${formatCreditAmount(used)} / ${formatCreditAmount(total)} ${unit} (${displayPercent}% used)`;
              } else {
                readoutText = `${formatCreditAmount(left)} / ${formatCreditAmount(total)} ${unit} (${remaining}% left)`;
              }
            } else {
              readoutText = showUsed
                ? gt`${displayPercent}% used`
                : gt`${remaining}% left`;
            }

            return (
              <div key={window.id} className="space-y-1.5">
                <div className="flex items-center justify-between gap-3 text-xs">
                  <span className="font-medium text-foreground">{window.label}</span>
                  <span className="tabular-nums text-muted-foreground">
                    {readoutText}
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
      ) : (
        <div className="text-xs text-muted-foreground italic py-1">
          {provider.usageLimits?.unavailable?.message || gt`Waiting for credit usage limits probe…`}
        </div>
      )}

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
