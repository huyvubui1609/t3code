import {
  officialAcpRegistryIconUrlForAgentId,
  type EnvironmentId,
  type UsageProviderKind,
} from "@t3tools/contracts";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  collectLimitAccounts,
  collectLimitPools,
  type LimitAccount,
  type LimitPool,
  type LimitPoolMember,
  partitionCreditAccounts,
  remainingPercent,
  usageLimitDisplayPercent,
} from "@t3tools/shared/usageLimits";
import { formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { T, useGT, useMessages } from "gt-react";
import { CoinsIcon } from "lucide-react";
import type { ReactNode } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { providerClients } from "../settings/providerDriverMeta";
import { RedactedSensitiveText } from "../settings/RedactedSensitiveText";
import { barColor, useLimitPresentations } from "./UsageLimits";
import {
  AccountAvatar,
  AccountName,
  type LimitPresentations,
  pickerInitials,
} from "./UsageLimitsPooled";

// Every ACP Registry agent shares one driver, so the agent's registry icon tells them apart.
const ACP_REGISTRY_CREDIT_PROVIDERS = new Map([
  [officialAcpRegistryIconUrlForAgentId("github-copilot-cli"), "GitHub Copilot"],
]);

interface CreditProvider {
  readonly key: string;
  readonly label: string;
  readonly iconUrl: string | undefined;
  readonly pool: LimitPool;
}

function registryIconUrl(account: LimitAccount, presentations: LimitPresentations) {
  const instance = account.namedBy;
  if (account.driver !== "acpRegistry" || !instance) return undefined;
  return presentations
    .get(instance.environmentId)
    ?.serverConfig?.providers.find((provider) => provider.instanceId === instance.instanceId)
    ?.iconUrl;
}

function collectCreditProviders(
  presentations: LimitPresentations,
  now: number,
): readonly CreditProvider[] {
  const accounts = partitionCreditAccounts(collectLimitAccounts(presentations)).credit;
  const groups = new Map<string, LimitAccount[]>();
  for (const account of accounts) {
    const iconUrl = registryIconUrl(account, presentations);
    const key = iconUrl ? `${account.driver}:${iconUrl}` : account.driver;
    const members = groups.get(key);
    if (members) members.push(account);
    else groups.set(key, [account]);
  }
  return [...groups].flatMap(([key, members]) => {
    const pool = collectLimitPools(members, now)[0];
    if (!pool) return [];
    const iconUrl = registryIconUrl(members[0]!, presentations);
    return [
      {
        key,
        label:
          (iconUrl ? ACP_REGISTRY_CREDIT_PROVIDERS.get(iconUrl) : undefined) ??
          providerClients.get(pool.driver)?.label ??
          String(pool.driver),
        iconUrl,
        pool,
      },
    ];
  });
}

function creditCounts(window: LimitPoolMember["window"]) {
  const total = window.totalCount ?? 0;
  if (total <= 0) return null;
  const used = Math.min(total, window.usedCount ?? (window.usedPercent / 100) * total);
  return { used, total, unit: window.unit ?? "Credits" };
}

/** Credits of one provider's accounts, summed per unit. */
function creditTotals(pool: LimitPool) {
  const totals = new Map<string, { used: number; total: number }>();
  for (const { window } of pool.windows.flatMap((poolWindow) => poolWindow.members)) {
    const counts = creditCounts(window);
    if (!counts) continue;
    const current = totals.get(counts.unit) ?? { used: 0, total: 0 };
    totals.set(counts.unit, {
      used: current.used + counts.used,
      total: current.total + counts.total,
    });
  }
  return [...totals].map(([unit, { used, total }]) => ({ unit, used, total }));
}

function formatCreditAmount(value: number): string {
  if (Number.isInteger(value)) return String(value);
  return value.toFixed(2).replace(/\.?0+$/, "");
}

export function UsageCreditsSection({
  selectedEnvironmentIds,
  hiddenProviders,
  now,
}: {
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly now: number;
}) {
  const presentations = useLimitPresentations(selectedEnvironmentIds, hiddenProviders);
  const providers = collectCreditProviders(presentations, now);

  if (providers.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center rounded-xl border border-dashed py-12 text-center text-sm text-muted-foreground">
        <CoinsIcon className="mb-3 size-8 opacity-50" />
        <p className="font-medium text-foreground">
          <T>No credit-based providers configured</T>
        </p>
        <p className="mt-1 max-w-md text-xs">
          <T>
            Connect or configure an AI credit-based provider (such as Kiro or GitHub Copilot) to
            view credit balance and limits.
          </T>
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-8">
      {providers.map((provider) => (
        <CreditProviderSection
          key={provider.key}
          provider={provider}
          now={now}
          presentations={presentations}
        />
      ))}
    </div>
  );
}

function CreditStat({
  title,
  value,
  hint,
}: {
  readonly title: string;
  readonly value: ReactNode;
  readonly hint: string;
}) {
  return (
    <div className="flex flex-col gap-1 rounded-lg border border-border/60 p-4">
      <span className="text-xs font-medium text-muted-foreground">{title}</span>
      <span className="truncate text-2xl font-semibold text-foreground tabular-nums">{value}</span>
      <span className="text-2xs text-muted-foreground tabular-nums">{hint}</span>
    </div>
  );
}

function CreditProviderSection({
  provider,
  now,
  presentations,
}: {
  readonly provider: CreditProvider;
  readonly now: number;
  readonly presentations: LimitPresentations;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const gt = useGT();
  const { pool, label, iconUrl } = provider;
  const color = barColor(pool.driver);

  return (
    <section className="flex flex-col gap-3">
      <h2 className="flex items-center gap-2 text-sm font-medium text-foreground">
        <ProviderInstanceIcon
          driverKind={pool.driver}
          displayName={label}
          acpRegistryIconUrl={iconUrl}
          indicatorBackground="var(--background)"
          className="size-5"
          iconClassName="size-4 text-foreground/80"
        />
        {label}
      </h2>
      <div className="grid gap-3 sm:grid-cols-3">
        <CreditStat
          title={gt`Credit Accounts`}
          value={pool.accounts.length}
          hint={gt`Configured accounts`}
        />
        {creditTotals(pool).map(({ unit, used, total }) => {
          const amount = formatCreditAmount(showUsed ? used : total - used);
          const percent = Math.round(((showUsed ? used : total - used) / total) * 100);
          return (
            <CreditStat
              key={unit}
              title={gt`Total Pool (${{ unit }})`}
              value={`${amount} / ${formatCreditAmount(total)}`}
              hint={
                showUsed
                  ? gt`${{ amount }} ${{ unit }} used (${{ percent }}% used)`
                  : gt`${{ amount }} ${{ unit }} remaining (${{ percent }}% left)`
              }
            />
          );
        })}
      </div>
      {pool.windows.map((window) => (
        <div
          key={`${window.kind}:${window.id}`}
          className="flex flex-col gap-3 rounded-lg border border-border/60 p-4"
        >
          <span className="text-xs font-medium text-muted-foreground">{window.label}</span>
          <div className="flex min-w-0 flex-col divide-y divide-border/30">
            {window.members.map((member) => (
              <CreditAccountRow
                key={member.account.key}
                member={member}
                color={normalizeProviderAccentColor(member.account.accentColor) ?? color}
                iconUrl={iconUrl}
                now={now}
                presentations={presentations}
              />
            ))}
          </div>
        </div>
      ))}
    </section>
  );
}

function CreditAccountRow({
  member: { account, window },
  color,
  iconUrl,
  now,
  presentations,
}: {
  readonly member: LimitPoolMember;
  readonly color: string;
  readonly iconUrl: string | undefined;
  readonly now: number;
  readonly presentations: LimitPresentations;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const gt = useGT();
  const m = useMessages();
  const remaining = remainingPercent(window);
  const displayed = usageLimitDisplayPercent(remaining, showUsed);
  const resetsIn = formatResetsIn(window, now, m);
  const counts = creditCounts(window);
  const amount = counts
    ? `${formatCreditAmount(showUsed ? counts.used : counts.total - counts.used)} / ${formatCreditAmount(counts.total)} ${counts.unit}`
    : null;
  const name =
    account.displayName ??
    account.email ??
    providerClients.get(account.driver)?.label ??
    String(account.driver);
  const summary = [
    showUsed
      ? gt`${{ name }}: ${{ used: displayed }}% used`
      : gt`${{ name }}: ${{ remaining }}% left`,
    amount,
    resetsIn,
  ]
    .filter(Boolean)
    .join(", ");

  return (
    <div className="flex flex-col gap-1.5 py-2.5 first:pt-0 last:pb-0">
      <div className="flex items-center justify-between gap-2 text-xs">
        <div className="flex min-w-0 items-center gap-2">
          <AccountAvatar
            account={account}
            badgeText={pickerInitials(account, presentations)}
            acpRegistryIconUrl={iconUrl}
          />
          <AccountName account={account} className="truncate font-medium text-foreground" />
          {account.email && account.displayName ? (
            <span className="hidden max-w-[12rem] truncate sm:inline-block">
              <RedactedSensitiveText
                value={account.email}
                ariaLabel={gt`Toggle account email visibility`}
                revealTooltip={gt`Click to reveal email`}
                hideTooltip={gt`Click to hide email`}
                className="text-2xs text-muted-foreground"
              />
            </span>
          ) : null}
          {account.plan ? (
            <span className="rounded bg-muted px-1.5 py-0.5 text-3xs font-medium tracking-wider text-muted-foreground uppercase">
              {account.plan}
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-2 tabular-nums">
          {resetsIn ? <span className="text-2xs text-muted-foreground">{resetsIn}</span> : null}
          {amount ? <span className="text-2xs text-muted-foreground">{amount}</span> : null}
          <span className="text-xs font-semibold text-foreground">{displayed}%</span>
        </div>
      </div>
      <div
        role="img"
        aria-label={summary}
        className="h-2.5 w-full overflow-hidden rounded-full bg-muted"
      >
        <div
          className="h-full rounded-full opacity-45 transition-all duration-300"
          style={{ width: `${displayed}%`, backgroundColor: color }}
        />
      </div>
    </div>
  );
}
