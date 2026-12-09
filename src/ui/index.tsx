import React, { useEffect, useRef, useState } from 'react';
import { useHostContext, usePluginAction, usePluginData, usePluginToast } from '@paperclipai/plugin-sdk/ui';

import { GITHUB_SYNC_PLUGIN_ID } from '../plugin-id.ts';
import { GITHUB_ROUTE_EVENTS, GITHUB_WEBHOOK_ENDPOINT_KEY, normalizeGitHubEventRoutes } from '../github-webhooks.ts';
import { fetchJson } from './http.ts';
import { resolveOrCreateCompanySecret as resolveOrCreateCompanySecretRequest, type CompanySecretSummary } from './host-secrets.ts';
import { resolveInstalledGitHubSyncPluginId } from './plugin-installation.ts';
import { hasLegacyPluginSecretRefs, mergePluginConfig, type GitHubSyncPluginConfig, type GitHubSyncPluginConfigPatch, normalizePluginConfig } from './plugin-config.ts';

const HOST_BUTTON_BASE_CLASSNAME = [
  'inline-flex items-center justify-center whitespace-nowrap text-sm font-medium',
  'transition-[color,background-color,border-color,box-shadow,opacity]',
  'disabled:pointer-events-none disabled:opacity-50',
  "[&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4",
  '[&_svg]:shrink-0 outline-none focus-visible:border-ring',
  'focus-visible:ring-ring/50 focus-visible:ring-[3px]',
  'aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 aria-invalid:border-destructive',
  'rounded-md gap-1.5 shrink-0 shadow-xs'
].join(' ');
const HOST_DEFAULT_BUTTON_CLASSNAME = [
  HOST_BUTTON_BASE_CLASSNAME,
  'bg-primary text-primary-foreground hover:bg-primary/90'
].join(' ');
const HOST_OUTLINE_BUTTON_CLASSNAME = [
  HOST_BUTTON_BASE_CLASSNAME,
  'border bg-background shadow-xs hover:bg-accent hover:text-accent-foreground',
  'dark:bg-input/30 dark:border-input dark:hover:bg-input/50'
].join(' ');
const HOST_DESTRUCTIVE_BUTTON_CLASSNAME = [
  HOST_BUTTON_BASE_CLASSNAME,
  'bg-destructive text-white hover:bg-destructive/90',
  'focus-visible:ring-destructive/20 dark:focus-visible:ring-destructive/40'
].join(' ');
const HOST_SUCCESS_BUTTON_CLASSNAME = [
  HOST_BUTTON_BASE_CLASSNAME,
  'ghsync__button-tone ghsync__button-tone--success'
].join(' ');
const HOST_WARNING_BUTTON_CLASSNAME = [
  HOST_BUTTON_BASE_CLASSNAME,
  'ghsync__button-tone ghsync__button-tone--warning'
].join(' ');
const HOST_ACTION_BUTTON_SIZE_CLASSNAME = 'h-9 px-4 py-2 has-[>svg]:px-3';
const HOST_INLINE_BUTTON_SIZE_CLASSNAME = 'h-8 px-3 has-[>svg]:px-2.5';

type PluginActionButtonVariant = 'primary' | 'secondary' | 'danger' | 'success' | 'warning';
type PluginActionButtonSize = 'default' | 'sm';

function getPluginActionClassName(options?: {
  variant?: PluginActionButtonVariant;
  size?: PluginActionButtonSize;
  extraClassName?: string;
}): string {
  const variant = options?.variant ?? 'secondary';
  const size = options?.size ?? 'default';
  const variantClassName =
    variant === 'primary'
      ? HOST_DEFAULT_BUTTON_CLASSNAME
      : variant === 'success'
        ? HOST_SUCCESS_BUTTON_CLASSNAME
        : variant === 'warning'
          ? HOST_WARNING_BUTTON_CLASSNAME
      : variant === 'danger'
        ? HOST_DESTRUCTIVE_BUTTON_CLASSNAME
        : HOST_OUTLINE_BUTTON_CLASSNAME;
  const sizeClassName = size === 'sm' ? HOST_INLINE_BUTTON_SIZE_CLASSNAME : HOST_ACTION_BUTTON_SIZE_CLASSNAME;

  return ['ghsync__button', variantClassName, sizeClassName, options?.extraClassName].filter(Boolean).join(' ');
}

function LoadingSpinner(props: {
  className?: string;
  size?: 'sm' | 'md' | 'lg';
  label?: string;
}): React.JSX.Element {
  const sizeClassName =
    props.size === 'sm'
      ? 'ghsync__spinner--sm'
      : props.size === 'lg'
        ? 'ghsync__spinner--lg'
        : 'ghsync__spinner--md';

  return (
    <span
      role="status"
      aria-label={props.label ?? 'Loading'}
      className={['ghsync__spinner', sizeClassName, props.className].filter(Boolean).join(' ')}
    />
  );
}

function LoadingButtonContent(props: {
  busy: boolean;
  label: string;
  busyLabel?: string;
  icon?: React.ReactNode;
}): React.JSX.Element {
  if (!props.busy && !props.icon) {
    return <>{props.label}</>;
  }

  return (
    <span className="ghsync__button-content">
      {props.busy ? <LoadingSpinner size="sm" className="ghsync__button-spinner" /> : props.icon ?? null}
      <span>{props.busy ? props.busyLabel ?? props.label : props.label}</span>
    </span>
  );
}

interface GitHubSyncSettings {
  githubTokenConfigured?: boolean;
  githubTokenLogin?: string;
  githubTokenNeedsConfigSync?: boolean;
  githubTokenConfigSyncRef?: string;
  updatedAt?: string;
}

interface TokenValidationResult {
  login: string;
}

interface GitHubAppInstallationOption {
  id: number;
  account: string;
  accountType: string;
  repositorySelection: string;
}

interface GitHubAppValidationResult {
  appId: string;
  slug: string;
  name: string;
  login: string;
  installations: GitHubAppInstallationOption[];
}

/**
 * Picks the App installation this company should use: the only one, or the one whose account owns
 * the company's first mapped repository.
 */
export function selectGitHubAppInstallation(
  installations: GitHubAppInstallationOption[],
  account: string
): GitHubAppInstallationOption {
  if (installations.length === 0) {
    throw new Error('This GitHub App is not installed on any account yet. Install it on the organization first.');
  }

  const requestedAccount = account.trim().toLowerCase();
  if (requestedAccount) {
    const match = installations.find((installation) => installation.account.toLowerCase() === requestedAccount);
    if (!match) {
      throw new Error(
        `This GitHub App is not installed on ${account.trim()}. It is installed on `
        + `${installations.map((installation) => installation.account).join(', ')}.`
      );
    }
    return match;
  }

  if (installations.length === 1) {
    return installations[0];
  }

  throw new Error(
    `This GitHub App is installed on ${installations.map((installation) => installation.account).join(', ')}. `
    + 'Enter the account this company should act on, then save the App again.'
  );
}

function GitHubAuthModeSwitch(props: {
  mode: 'token' | 'app';
  disabled: boolean;
  onChange: (mode: 'token' | 'app') => void;
}) {
  return (
    <div className="ghsync__button-row" role="radiogroup" aria-label="GitHub authentication">
      <button
        type="button"
        role="radio"
        aria-checked={props.mode === 'token'}
        className={getPluginActionClassName({ variant: props.mode === 'token' ? 'primary' : 'secondary' })}
        disabled={props.disabled}
        onClick={() => props.onChange('token')}
      >
        Personal token
      </button>
      <button
        type="button"
        role="radio"
        aria-checked={props.mode === 'app'}
        className={getPluginActionClassName({ variant: props.mode === 'app' ? 'primary' : 'secondary' })}
        disabled={props.disabled}
        onClick={() => props.onChange('app')}
      >
        GitHub App
      </button>
    </div>
  );
}

interface GitHubWebhookSettingsData {
  companyConfigured: boolean;
  appConfigured: boolean;
  appSlug?: string;
  webhookSecretConfigured: boolean;
  routes: unknown[];
  agents: Array<{ id: string; name: string; status?: string }>;
}

const GITHUB_EVENT_ROUTES_EXAMPLE = `[
  {
    "id": "ai-review",
    "event": "ci_completed",
    "agentId": "<reviewer agent id>",
    "repositories": ["micronaut-projects/*"],
    "excludedLabels": ["risk-tier: t0"],
    "instructions": "Run the AI review on this pull request."
  }
]`;

function generateGitHubWebhookSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * GitHub App events: the webhook URL to paste into the App, its secret, and the routes that decide
 * which events wake which agent. Routes are validated with the same rules the worker applies.
 */
function GitHubEventRoutesSection(props: {
  companyId: string | null;
  pluginIdFromLocation: string | null;
  disabled: boolean;
}): React.JSX.Element | null {
  const toast = usePluginToast();
  const data = usePluginData<GitHubWebhookSettingsData>(
    'settings.githubWebhooks',
    props.companyId ? { companyId: props.companyId } : {}
  );
  const [routesDraft, setRoutesDraft] = useState<string | null>(null);
  const [newSecret, setNewSecret] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [savingSecret, setSavingSecret] = useState(false);

  if (!props.companyId) {
    return null;
  }

  const companyId = props.companyId;
  const saved = data.data;
  const savedRoutesText = saved && saved.routes.length > 0 ? JSON.stringify(saved.routes, null, 2) : '';
  const routesText = routesDraft ?? savedRoutesText;
  let routesError: string | null = null;
  let parsedRoutes: unknown[] = [];
  if (routesText.trim()) {
    try {
      const parsed = JSON.parse(routesText) as unknown;
      normalizeGitHubEventRoutes(parsed);
      parsedRoutes = parsed as unknown[];
    } catch (error) {
      routesError = error instanceof SyntaxError ? `Invalid JSON: ${error.message}` : getActionErrorMessage(error, 'Invalid routes.');
    }
  }
  const knownAgentIds = new Set((saved?.agents ?? []).map((agent) => agent.id));
  const unknownAgents = routesError
    ? []
    : parsedRoutes
      .map((route) => String((route as Record<string, unknown>).agentId ?? '').trim())
      .filter((agentId) => agentId && knownAgentIds.size > 0 && !knownAgentIds.has(agentId));
  const webhookUrl = `${window.location.origin}/api/plugins/${GITHUB_SYNC_PLUGIN_ID}/webhooks/${GITHUB_WEBHOOK_ENDPOINT_KEY}`;
  const dirty = routesDraft !== null && routesDraft !== savedRoutesText;
  const canSave = !props.disabled && !saving && !routesError && unknownAgents.length === 0 && dirty;

  // The secret is saved as soon as it is generated, so copying it into GitHub without a second
  // click can never leave GitHub signing with a secret Paperclip does not have.
  async function handleGenerateSecret(): Promise<void> {
    setSavingSecret(true);
    try {
      const pluginId = await resolveCurrentPluginId(props.pluginIdFromLocation);
      if (!pluginId) {
        throw new Error('Plugin id is required to save the webhook secret.');
      }

      const secretValue = generateGitHubWebhookSecret();
      const secretName = `github_sync_webhook_secret_${companyId.replace(/[^a-z0-9]+/gi, '_').toLowerCase()}`;
      const secret = await resolveOrCreateCompanySecret(companyId, secretName, secretValue);
      await patchPluginConfig(pluginId, companyId, { githubWebhookSecretRefs: { [companyId]: secret.id } });
      setNewSecret(secretValue);
      toast({ title: 'Webhook secret saved', body: 'Paste it into the GitHub App webhook settings.', tone: 'success' });
      await data.refresh();
    } catch (error) {
      toast({
        title: 'Could not save the webhook secret',
        body: getActionErrorMessage(error, 'Saving the webhook secret failed.'),
        tone: 'error'
      });
    } finally {
      setSavingSecret(false);
    }
  }

  async function handleSave(): Promise<void> {
    setSaving(true);
    try {
      const pluginId = await resolveCurrentPluginId(props.pluginIdFromLocation);
      if (!pluginId) {
        throw new Error('Plugin id is required to save event routes.');
      }

      await patchPluginConfig(pluginId, companyId, {
        githubEventRoutesByCompanyId: { [companyId]: parsedRoutes.length > 0 ? parsedRoutes : null }
      });
      setRoutesDraft(null);
      toast({ title: 'Event routes saved', tone: 'success' });
      await data.refresh();
    } catch (error) {
      toast({
        title: 'Could not save GitHub events',
        body: getActionErrorMessage(error, 'Saving the event routes failed.'),
        tone: 'error'
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="ghsync__section">
      <div className="ghsync__section-head">
        <div className="ghsync__section-copy">
          <div className="ghsync__section-title-row">
            <h4>GitHub App events</h4>
            <div className="ghsync__section-tags">
              <span className="ghsync__scope-pill ghsync__scope-pill--company">Company</span>
            </div>
          </div>
          <p>
            GitHub sends App events here, and each matching route wakes its agent with the event as context. No Paperclip
            issue is created.
          </p>
        </div>
        <span className={`ghsync__badge ${getToneClass(saved?.webhookSecretConfigured ? 'success' : 'neutral')}`}>
          {saved?.webhookSecretConfigured ? 'Secret saved' : 'No secret'}
        </span>
      </div>

      {saved && !saved.appConfigured ? (
        <p className="ghsync__hint">Save the GitHub App above first: events are only accepted from that App's installation.</p>
      ) : null}

      <div className="ghsync__field">
        <label htmlFor="github-webhook-url">Webhook URL</label>
        <input id="github-webhook-url" className="ghsync__input" type="text" readOnly value={webhookUrl} />
        <span>
          In the GitHub App settings, set this as the webhook URL, turn the webhook on, and subscribe to the events your
          routes use (Pull request, Issues, Issue comment, Pull request review, Pull request review comment, Check suite,
          Workflow run).
        </span>
      </div>

      <div className="ghsync__field">
        <label htmlFor="github-webhook-secret">Webhook secret</label>
        {newSecret !== null ? (
          <>
            <input id="github-webhook-secret" className="ghsync__input" type="text" readOnly value={newSecret} />
            <span>Saved. Copy it into the App's webhook secret now: it is not shown again once you leave this page.</span>
          </>
        ) : (
          <div className="ghsync__button-row">
            <button
              type="button"
              className={getPluginActionClassName({ variant: 'secondary' })}
              disabled={props.disabled}
              onClick={() => {
                void handleGenerateSecret();
              }}
            >
              <LoadingButtonContent
                busy={savingSecret}
                label={saved?.webhookSecretConfigured ? 'Replace secret' : 'Generate secret'}
                busyLabel="Saving…"
              />
            </button>
          </div>
        )}
      </div>

      <div className="ghsync__field">
        <label htmlFor="github-event-routes">Event routes (JSON)</label>
        <textarea
          id="github-event-routes"
          className="ghsync__input"
          rows={12}
          value={routesText}
          disabled={props.disabled}
          onChange={(event) => setRoutesDraft(event.currentTarget.value)}
          placeholder={GITHUB_EVENT_ROUTES_EXAMPLE}
          spellCheck={false}
        />
        <span>
          Events: {GITHUB_ROUTE_EVENTS.join(', ')}. Optional filters: actions, repositories, includeDrafts,
          includeBotAuthors, skipPrivateRepositories, requiredLabels, excludedLabels, excludedAuthors, requireMention (comments), authorTrust, handoffLabels, ownPullRequestsOnly, pullRequestsOnly, issuesOnly and followUp (comments), giveUpLabels, backlogPerDay, backlogUpdatedWithinDays,
          maxWakesPerExternalAuthorPerDay and instructions.
        </span>
        {routesError ? <p className="ghsync__hint ghsync__hint--error">{routesError}</p> : null}
        {unknownAgents.length > 0 ? (
          <p className="ghsync__hint ghsync__hint--error">Unknown agent id: {unknownAgents.join(', ')}</p>
        ) : null}
        {saved && saved.agents.length > 0 ? (
          <span>
            Agents: {saved.agents.map((agent) => `${agent.name} (${agent.id})`).join(', ')}
          </span>
        ) : null}
      </div>

      <div className="ghsync__actions">
        <div className="ghsync__button-row">
          <button
            type="button"
            className={getPluginActionClassName({ variant: 'primary' })}
            disabled={!canSave}
            onClick={() => {
              void handleSave();
            }}
          >
            <LoadingButtonContent busy={saving} label="Save event routes" busyLabel="Saving…" />
          </button>
        </div>
      </div>
    </section>
  );
}

interface PluginConfigResponse {
  configJson?: Record<string, unknown> | null;
}

type ThemeMode = 'light' | 'dark';
type Tone = 'neutral' | 'success' | 'warning' | 'info' | 'danger';

interface ThemePalette {
  text: string;
  title: string;
  muted: string;
  surface: string;
  surfaceAlt: string;
  surfaceRaised: string;
  border: string;
  borderSoft: string;
  inputBg: string;
  inputBorder: string;
  inputText: string;
  badgeBg: string;
  badgeBorder: string;
  badgeText: string;
  primaryBg: string;
  primaryBorder: string;
  primaryText: string;
  secondaryBg: string;
  secondaryBorder: string;
  secondaryText: string;
  dangerBg: string;
  dangerBorder: string;
  dangerText: string;
  successBg: string;
  successBorder: string;
  successText: string;
  warningBg: string;
  warningBorder: string;
  warningText: string;
  infoBg: string;
  infoBorder: string;
  infoText: string;
  shadow: string;
}

const LIGHT_PALETTE: ThemePalette = {
  text: '#18181b',
  title: '#09090b',
  muted: '#71717a',
  surface: '#ffffff',
  surfaceAlt: '#fafafa',
  surfaceRaised: '#f5f5f5',
  border: '#e4e4e7',
  borderSoft: '#f4f4f5',
  inputBg: '#ffffff',
  inputBorder: '#d4d4d8',
  inputText: '#18181b',
  badgeBg: '#fafafa',
  badgeBorder: '#e4e4e7',
  badgeText: '#3f3f46',
  primaryBg: '#18181b',
  primaryBorder: '#18181b',
  primaryText: '#fafafa',
  secondaryBg: '#ffffff',
  secondaryBorder: '#d4d4d8',
  secondaryText: '#27272a',
  dangerBg: '#fff1f2',
  dangerBorder: '#fecdd3',
  dangerText: '#be123c',
  successBg: '#f0fdf4',
  successBorder: '#bbf7d0',
  successText: '#166534',
  warningBg: '#fffbeb',
  warningBorder: '#fde68a',
  warningText: '#a16207',
  infoBg: '#eff6ff',
  infoBorder: '#bfdbfe',
  infoText: '#1d4ed8',
  shadow: '0 12px 30px rgba(15, 23, 42, 0.05)'
};

const DARK_PALETTE: ThemePalette = {
  text: '#f5f5f5',
  title: '#fafafa',
  muted: '#a1a1aa',
  surface: 'rgba(10, 10, 11, 0.96)',
  surfaceAlt: 'rgba(15, 15, 17, 1)',
  surfaceRaised: 'rgba(19, 19, 24, 1)',
  border: 'rgba(63, 63, 70, 0.92)',
  borderSoft: 'rgba(39, 39, 42, 1)',
  inputBg: 'rgba(15, 15, 17, 1)',
  inputBorder: 'rgba(63, 63, 70, 1)',
  inputText: '#fafafa',
  badgeBg: 'rgba(24, 24, 27, 0.9)',
  badgeBorder: 'rgba(63, 63, 70, 1)',
  badgeText: '#d4d4d8',
  primaryBg: '#f4f4f5',
  primaryBorder: 'rgba(82, 82, 91, 1)',
  primaryText: '#111113',
  secondaryBg: 'rgba(24, 24, 27, 1)',
  secondaryBorder: 'rgba(63, 63, 70, 1)',
  secondaryText: '#e4e4e7',
  dangerBg: 'rgba(69, 10, 10, 0.24)',
  dangerBorder: 'rgba(127, 29, 29, 0.8)',
  dangerText: '#fca5a5',
  successBg: 'rgba(20, 83, 45, 0.16)',
  successBorder: 'rgba(34, 197, 94, 0.25)',
  successText: '#bbf7d0',
  warningBg: 'rgba(146, 64, 14, 0.2)',
  warningBorder: 'rgba(245, 158, 11, 0.24)',
  warningText: '#fcd34d',
  infoBg: 'rgba(29, 78, 216, 0.2)',
  infoBorder: 'rgba(96, 165, 250, 0.24)',
  infoText: '#93c5fd',
  shadow: '0 18px 40px rgba(0, 0, 0, 0.24)'
};

function getActionErrorMessage(error: unknown, fallback: string): string {
  if (error && typeof error === 'object') {
    const code =
      'code' in error && typeof (error as { code?: unknown }).code === 'string'
        ? (error as { code: string }).code.trim()
        : '';
    const message =
      'message' in error && typeof (error as { message?: unknown }).message === 'string'
        ? (error as { message: string }).message.trim()
        : '';
    const details = 'details' in error ? (error as { details?: unknown }).details : undefined;
    const detailsMessage =
      details && typeof details === 'object' && 'message' in details && typeof (details as { message?: unknown }).message === 'string'
        ? (details as { message: string }).message.trim()
        : '';

    if (code === 'WORKER_ERROR' && detailsMessage) {
      return detailsMessage;
    }

    if (message) {
      return message;
    }

    if (detailsMessage) {
      return detailsMessage;
    }
  }

  if (typeof error === 'string' && error.trim()) {
    return error.trim();
  }

  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }

  return fallback;
}

const SHARED_PROGRESS_STYLES = `
.ghsync-progress {
  display: grid;
  gap: 10px;
  padding: 14px;
  border-radius: 10px;
  border: 1px solid var(--ghsync-info-border);
  background: var(--ghsync-info-bg);
}

.ghsync-progress--compact {
  gap: 8px;
  padding: 12px;
}

.ghsync-progress__header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.ghsync-progress__copy strong {
  display: block;
  font-size: 13px;
  color: var(--ghsync-title);
}

.ghsync-progress__copy span {
  display: block;
  margin-top: 4px;
  color: var(--ghsync-muted);
  font-size: 12px;
  line-height: 1.5;
}

.ghsync-progress__pill {
  display: inline-flex;
  align-items: center;
  min-height: 24px;
  padding: 0 10px;
  border-radius: 999px;
  border: 1px solid var(--ghsync-info-border);
  background: var(--ghsync-surfaceAlt);
  color: var(--ghsync-info-text);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  white-space: nowrap;
}

.ghsync-progress__track {
  position: relative;
  overflow: hidden;
  height: 10px;
  border-radius: 999px;
  border: 1px solid var(--ghsync-border-soft);
  background: var(--ghsync-surfaceRaised);
}

.ghsync-progress__fill {
  height: 100%;
  min-width: 12px;
  border-radius: inherit;
  background: linear-gradient(90deg, var(--ghsync-info-border) 0%, var(--ghsync-info-text) 100%);
  transition: width 220ms ease;
}

.ghsync-progress__fill--indeterminate {
  width: 34%;
  animation: ghsync-progress-slide 1.4s ease-in-out infinite;
}

.ghsync-progress__meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.ghsync-progress__meta span {
  color: var(--ghsync-muted);
  font-size: 11px;
  line-height: 1.5;
}

@keyframes ghsync-progress-slide {
  0% {
    transform: translateX(-120%);
  }

  100% {
    transform: translateX(320%);
  }
}

@media (max-width: 640px) {
  .ghsync-progress__header,
  .ghsync-progress__meta {
    align-items: stretch;
    flex-direction: column;
  }

  .ghsync-diagnostics__layout--split {
    grid-template-columns: 1fr;
  }
}
`;

const SHARED_LOADING_STYLES = `
@keyframes ghsync-spin {
  to {
    transform: rotate(360deg);
  }
}

@keyframes ghsync-skeleton-shimmer {
  0% {
    background-position: 200% 0;
  }

  100% {
    background-position: -200% 0;
  }
}

.ghsync__spinner {
  display: inline-block;
  flex: 0 0 auto;
  border-radius: 999px;
  border: 1.75px solid currentColor;
  border-right-color: transparent;
  animation: ghsync-spin 0.8s linear infinite;
}

.ghsync__spinner--sm {
  width: 12px;
  height: 12px;
}

.ghsync__spinner--md {
  width: 16px;
  height: 16px;
  border-width: 2px;
}

.ghsync__spinner--lg {
  width: 20px;
  height: 20px;
  border-width: 2px;
}

.ghsync__button-content {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-width: 0;
}

.ghsync__button-tone {
  border: 1px solid transparent;
}

.ghsync__button-tone--success {
  border-color: var(--ghsync-success-border);
  background: var(--ghsync-success-bg);
  color: var(--ghsync-success-text);
}

.ghsync__button-tone--success:hover {
  background: color-mix(in srgb, var(--ghsync-success-bg) 72%, var(--ghsync-success-border));
  color: var(--ghsync-success-text);
}

.ghsync__button-tone--warning {
  border-color: var(--ghsync-warning-border);
  background: var(--ghsync-warning-bg);
  color: var(--ghsync-warning-text);
}

.ghsync__button-tone--warning:hover {
  background: color-mix(in srgb, var(--ghsync-warning-bg) 72%, var(--ghsync-warning-border));
  color: var(--ghsync-warning-text);
}

.ghsync__loading-inline {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  color: var(--ghsync-muted);
  font-size: 12px;
  font-weight: 600;
  line-height: 1.5;
}

.ghsync__loading-state {
  display: grid;
  justify-items: center;
  gap: 10px;
  padding: 20px 18px;
  text-align: center;
  color: var(--ghsync-muted);
}

.ghsync__loading-state strong {
  color: var(--ghsync-title);
  font-size: 13px;
  line-height: 1.4;
}

.ghsync__loading-state--compact {
  display: inline-flex;
  align-items: center;
  justify-items: initial;
  gap: 8px;
  padding: 0;
  text-align: left;
}

.ghsync__loading-state--compact strong {
  font-size: 12px;
}

.ghsync__skeleton {
  display: block;
  border-radius: 999px;
  background:
    linear-gradient(
      90deg,
      color-mix(in srgb, var(--ghsync-surfaceRaised) 82%, var(--ghsync-border-soft)) 0%,
      color-mix(in srgb, var(--ghsync-surface) 92%, var(--ghsync-surfaceRaised)) 50%,
      color-mix(in srgb, var(--ghsync-surfaceRaised) 82%, var(--ghsync-border-soft)) 100%
    );
  background-size: 200% 100%;
  animation: ghsync-skeleton-shimmer 1.35s ease-in-out infinite;
}
`;

const PAGE_STYLES = `
.ghsync {
  display: grid;
  gap: 16px;
  color: var(--ghsync-text);
  font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
}

.ghsync * {
  box-sizing: border-box;
}

.ghsync button,
.ghsync input {
  font-family: inherit;
}

.ghsync__header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}

.ghsync__header-copy {
  min-width: 0;
}

.ghsync__header-copy h2 {
  margin: 0;
  font-size: 20px;
  line-height: 1.2;
  font-weight: 700;
  color: var(--ghsync-title);
}

.ghsync__header-copy p {
  margin: 8px 0 0;
  max-width: 760px;
  color: var(--ghsync-muted);
  font-size: 13px;
  line-height: 1.55;
}

.ghsync__scope-overview {
  display: grid;
  gap: 12px;
  grid-template-columns: repeat(2, minmax(0, 1fr));
}

.ghsync__scope-card {
  display: grid;
  gap: 12px;
  padding: 16px;
  border-radius: 12px;
  border: 1px solid var(--ghsync-border-soft);
  background: var(--ghsync-surfaceRaised);
}

.ghsync__scope-card--company {
  border-color: var(--ghsync-border);
  background:
    linear-gradient(180deg, color-mix(in srgb, var(--ghsync-surfaceRaised) 82%, var(--ghsync-success-bg)), var(--ghsync-surfaceRaised));
}

.ghsync__scope-card--global {
  border-color: var(--ghsync-info-border);
  background:
    linear-gradient(180deg, color-mix(in srgb, var(--ghsync-surfaceRaised) 78%, var(--ghsync-info-bg)), var(--ghsync-surfaceRaised));
}

.ghsync__scope-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.ghsync__scope-kicker {
  display: block;
  color: var(--ghsync-muted);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

.ghsync__scope-card .ghsync__scope-name {
  margin: 0;
  font-size: 22px;
  line-height: 1.15;
  font-weight: 700;
  color: var(--ghsync-title);
}

.ghsync__scope-card p {
  margin: 0;
  color: var(--ghsync-muted);
  font-size: 12px;
  line-height: 1.55;
}

.ghsync__scope-points {
  display: grid;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.ghsync__scope-points li {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  color: var(--ghsync-text);
  font-size: 12px;
  line-height: 1.5;
}

.ghsync__scope-points li::before {
  content: "";
  width: 7px;
  height: 7px;
  margin-top: 5px;
  flex: 0 0 auto;
  border-radius: 999px;
  background: currentColor;
  opacity: 0.65;
}

.ghsync__layout {
  display: grid;
  gap: 16px;
  align-items: start;
  grid-template-columns: minmax(0, 1.45fr) minmax(260px, 0.8fr);
}

.ghsync__card {
  overflow: hidden;
  border-radius: 12px;
  border: 1px solid var(--ghsync-border);
  background: var(--ghsync-surface);
  box-shadow: var(--ghsync-shadow);
}

.ghsync__card-header {
  padding: 16px 18px;
  border-bottom: 1px solid var(--ghsync-border-soft);
}

.ghsync__card-header h3 {
  margin: 0;
  font-size: 14px;
  font-weight: 700;
  color: var(--ghsync-title);
}

.ghsync__card-header p {
  margin: 6px 0 0;
  color: var(--ghsync-muted);
  font-size: 12px;
  line-height: 1.5;
}

.ghsync__loading,
.ghsync__message {
  margin: 0 18px;
}

.ghsync__loading {
  margin-top: 16px;
  color: var(--ghsync-muted);
  font-size: 12px;
}

.ghsync__message {
  margin-top: 16px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--ghsync-border-soft);
  background: var(--ghsync-surfaceAlt);
  color: var(--ghsync-text);
  font-size: 13px;
  line-height: 1.5;
}

.ghsync__message--error {
  border-color: var(--ghsync-danger-border);
  background: var(--ghsync-danger-bg);
  color: var(--ghsync-danger-text);
}

.ghsync-diagnostics {
  display: grid;
  gap: 10px;
  padding: 14px;
  border-radius: 10px;
  border: 1px solid var(--ghsync-dangerBorder);
  background: var(--ghsync-dangerBg);
}

.ghsync-diagnostics__header {
  display: grid;
  gap: 4px;
}

.ghsync-diagnostics__header strong {
  font-size: 13px;
  color: var(--ghsync-dangerText);
}

.ghsync-diagnostics__header span {
  color: var(--ghsync-muted);
  font-size: 12px;
  line-height: 1.5;
}

.ghsync-diagnostics__grid {
  display: grid;
  gap: 10px;
  grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
}

.ghsync-diagnostics__layout {
  display: grid;
  gap: 10px;
}

.ghsync-diagnostics__layout--split {
  grid-template-columns: minmax(220px, 300px) minmax(0, 1fr);
  align-items: start;
}

.ghsync-diagnostics__detail,
.ghsync-diagnostics__failures {
  display: grid;
  gap: 10px;
}

.ghsync-diagnostics__failures {
  max-height: 420px;
  overflow: auto;
  margin: 0;
  padding: 0;
  list-style: none;
}

.ghsync-diagnostics__failure {
  display: grid;
  gap: 6px;
  width: 100%;
  padding: 12px;
  border-radius: 10px;
  border: 1px solid var(--ghsync-dangerBorder);
  background: var(--ghsync-surfaceAlt);
  text-align: left;
  transition: border-color 160ms ease, background 160ms ease, transform 160ms ease;
}

.ghsync-diagnostics__failure-item {
  list-style: none;
}

.ghsync-diagnostics__failure:hover {
  border-color: var(--ghsync-dangerText);
  transform: translateY(-1px);
}

.ghsync-diagnostics__failure--active {
  border-color: var(--ghsync-dangerText);
  background: color-mix(in srgb, var(--ghsync-dangerBg) 35%, var(--ghsync-surfaceAlt));
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--ghsync-dangerText) 22%, transparent);
}

.ghsync-diagnostics__failure-title {
  color: var(--ghsync-title);
  font-size: 13px;
  line-height: 1.4;
}

.ghsync-diagnostics__failure-meta {
  color: var(--ghsync-muted);
  font-size: 11px;
  line-height: 1.4;
}

.ghsync-diagnostics__failure-preview {
  color: var(--ghsync-text);
  font-size: 12px;
  line-height: 1.5;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
  overflow: hidden;
}

.ghsync-diagnostics__item,
.ghsync-diagnostics__block {
  display: grid;
  gap: 6px;
  padding: 12px;
  border-radius: 10px;
  border: 1px solid var(--ghsync-dangerBorder);
  background: var(--ghsync-surfaceAlt);
}

.ghsync-diagnostics__label {
  color: var(--ghsync-dangerText);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
}

.ghsync-diagnostics__value {
  color: var(--ghsync-title);
  font-size: 13px;
  line-height: 1.5;
  word-break: break-word;
}

.ghsync-diagnostics__value--code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
  font-size: 12px;
  white-space: pre-wrap;
}

.ghsync__section {
  display: grid;
  gap: 14px;
  padding: 18px;
  border-top: 1px solid var(--ghsync-border-soft);
}

.ghsync__section-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.ghsync__section-head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  justify-content: flex-end;
}

.ghsync__section-copy {
  min-width: 0;
}

.ghsync__section-title-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.ghsync__section-copy h4 {
  margin: 0;
  font-size: 14px;
  font-weight: 700;
  color: var(--ghsync-title);
}

.ghsync__section-tags {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.ghsync__section-copy p {
  margin: 6px 0 0;
  color: var(--ghsync-muted);
  font-size: 12px;
  line-height: 1.5;
}

.ghsync__summary-line {
  margin: 8px 0 0;
  color: var(--ghsync-title);
  font-size: 12px;
  line-height: 1.5;
}

.ghsync__scope-pill {
  display: inline-flex;
  align-items: center;
  min-height: 22px;
  padding: 0 9px;
  border-radius: 999px;
  border: 1px solid var(--ghsync-border);
  background: transparent;
  color: var(--ghsync-title);
  font-size: 11px;
  font-weight: 700;
  line-height: 1;
  white-space: nowrap;
}

.ghsync__scope-pill--company {
  border-color: var(--ghsync-border);
  background: var(--ghsync-surface);
  color: var(--ghsync-title);
}

.ghsync__scope-pill--global {
  border-color: var(--ghsync-info-border);
  background: var(--ghsync-info-bg);
  color: var(--ghsync-info-text);
}

.ghsync__scope-pill--mixed {
  border-color: var(--ghsync-warning-border);
  background: var(--ghsync-warning-bg);
  color: var(--ghsync-warning-text);
}

.ghsync__badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 24px;
  padding: 0 10px;
  border-radius: 999px;
  border: 1px solid var(--ghsync-badge-border);
  background: var(--ghsync-badge-bg);
  color: var(--ghsync-badge-text);
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
  white-space: nowrap;
}

.ghsync__badge--success {
  border-color: var(--ghsync-success-border);
  background: var(--ghsync-success-bg);
  color: var(--ghsync-success-text);
}

.ghsync__badge--warning {
  border-color: var(--ghsync-warning-border);
  background: var(--ghsync-warning-bg);
  color: var(--ghsync-warning-text);
}

.ghsync__badge--info {
  border-color: var(--ghsync-info-border);
  background: var(--ghsync-info-bg);
  color: var(--ghsync-info-text);
}

.ghsync__badge--danger {
  border-color: var(--ghsync-danger-border);
  background: var(--ghsync-danger-bg);
  color: var(--ghsync-danger-text);
}

.ghsync__badge--neutral {
  border-color: var(--ghsync-border);
  background: transparent;
  color: var(--ghsync-muted);
}

.ghsync__badge-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: currentColor;
}

.ghsync__stack,
.ghsync__mapping-list,
.ghsync__side-body,
.ghsync__detail-list {
  display: grid;
  gap: 12px;
}

.ghsync__field {
  display: grid;
  gap: 8px;
}

.ghsync__field label {
  font-size: 12px;
  font-weight: 600;
  color: var(--ghsync-title);
}

.ghsync__input {
  width: 100%;
  min-height: 40px;
  border-radius: 10px;
  border: 1px solid var(--ghsync-input-border);
  background: var(--ghsync-input-bg);
  color: var(--ghsync-input-text);
  padding: 0 12px;
  outline: none;
}

.ghsync__input::placeholder {
  color: var(--ghsync-muted);
}

.ghsync__checkbox-field {
  display: flex;
  gap: 10px;
  align-items: flex-start;
}

.ghsync__checkbox-field input[type="checkbox"] {
  margin-top: 2px;
  accent-color: var(--ghsync-accent, currentColor);
}

.ghsync__checkbox-field-copy {
  display: grid;
  gap: 4px;
}

.ghsync__checkbox-field-copy label {
  font-size: 12px;
  font-weight: 600;
  color: var(--ghsync-title);
}

.ghsync__checkbox-field-copy span {
  font-size: 12px;
  color: var(--ghsync-muted);
}

.ghsync__input:focus {
  border-color: var(--ghsync-border);
}

.ghsync__input[readonly] {
  opacity: 0.78;
}

.ghsync__input:disabled {
  opacity: 0.72;
  cursor: not-allowed;
}

.ghsync__picker {
  position: relative;
  min-width: 0;
}

.ghsync__picker--full {
  width: 100%;
}

.ghsync__picker-trigger {
  box-sizing: border-box;
  width: fit-content;
  max-width: 100%;
  min-height: 0;
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  border-radius: 8px;
  border: 1px solid var(--ghsync-border);
  background: color-mix(in srgb, var(--ghsync-badgeBg) 72%, transparent);
  color: var(--ghsync-text);
  padding: 4px 8px;
  text-align: left;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease;
}

.ghsync__picker-trigger:disabled {
  opacity: 0.72;
  cursor: not-allowed;
}

.ghsync__picker-trigger:focus,
.ghsync__picker-trigger:focus-visible {
  outline: none;
  border-color: var(--ghsync-border);
}

.ghsync__picker-trigger:hover {
  background: var(--ghsync-surfaceRaised);
}

.ghsync__picker--full .ghsync__picker-trigger {
  width: 100%;
}

.ghsync__picker-trigger--assignee {
  min-width: 10rem;
  font-size: 14px;
  font-weight: 500;
}

.ghsync__picker-trigger--status {
  font-size: 12px;
}

.ghsync__picker-trigger-main {
  min-width: 0;
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.ghsync__picker-agent-icon {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  color: var(--ghsync-muted);
}

.ghsync__picker-agent-icon svg {
  width: 14px;
  height: 14px;
}

.ghsync__picker-trigger-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ghsync__picker-trigger-icon {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  color: var(--ghsync-muted);
}

.ghsync__picker-trigger-icon svg,
.ghsync__picker-option-check svg {
  width: 16px;
  height: 16px;
}

.ghsync__picker-panel {
  box-sizing: border-box;
  position: absolute;
  top: calc(100% + 8px);
  left: 0;
  z-index: 30;
  border-radius: 8px;
  border: 1px solid var(--ghsync-border);
  background: var(--ghsync-surfaceAlt);
  box-shadow: var(--ghsync-shadow);
  padding: 4px;
}

.ghsync__picker-panel--assignee {
  width: min(20rem, 100%);
  max-width: calc(100vw - 2rem);
}

.ghsync__picker-panel--status {
  width: 9rem;
}

.ghsync__picker-search {
  padding: 2px 2px 6px;
}

.ghsync__picker-search-input {
  width: 100%;
  min-height: 32px;
  border-radius: 6px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--ghsync-input-text);
  padding: 0 8px;
  font-size: 14px;
  outline: none;
}

.ghsync__picker-search-input::placeholder {
  color: var(--ghsync-muted);
}

.ghsync__picker-search-input:focus,
.ghsync__picker-search-input:focus-visible {
  border-color: var(--ghsync-input-border);
  background: var(--ghsync-surfaceRaised);
}

.ghsync__picker-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 240px;
  overflow: auto;
}

.ghsync__picker-option {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--ghsync-input-text);
  padding: 6px 8px;
  text-align: left;
  cursor: pointer;
}

.ghsync__picker-option:hover,
.ghsync__picker-option:focus,
.ghsync__picker-option:focus-visible,
.ghsync__picker-option--selected {
  outline: none;
  background: var(--ghsync-surfaceRaised);
}

.ghsync__picker-panel--assignee .ghsync__picker-option {
  font-size: 14px;
  touch-action: manipulation;
}

.ghsync__picker-panel--status .ghsync__picker-option {
  font-size: 12px;
}

.ghsync__picker-option-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ghsync__picker-option-check {
  flex: 0 0 auto;
  color: var(--ghsync-muted);
}

.ghsync__picker-empty {
  padding: 10px 12px;
  color: var(--ghsync-muted);
  font-size: 13px;
}

.ghsync__select-dot {
  width: 10px;
  height: 10px;
  flex: 0 0 auto;
  border-radius: 999px;
  border: 1px solid currentColor;
  background: transparent;
}

.ghsync__select-dot--neutral {
  color: var(--ghsync-muted);
}

.ghsync__select-dot--blue {
  color: #60a5fa;
}

.ghsync__select-dot--yellow {
  color: #facc15;
}

.ghsync__select-dot--violet {
  color: #a78bfa;
}

.ghsync__select-dot--green {
  color: #34d399;
}

.ghsync__select-dot--red {
  color: #f87171;
}

.ghsync__hint,
.ghsync__note,
.ghsync__check span {
  margin: 0;
  color: var(--ghsync-muted);
  font-size: 12px;
  line-height: 1.5;
}

.ghsync__hint--error {
  color: var(--ghsync-danger-text);
}

.ghsync__actions,
.ghsync__section-footer,
.ghsync__connected,
.ghsync__locked,
.ghsync__sync-summary,
.ghsync__mapping-head,
.ghsync__check-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.ghsync__section-footer {
  justify-content: flex-end;
}

.ghsync__connected,
.ghsync__locked,
.ghsync__sync-summary,
.ghsync__check {
  border: 1px solid var(--ghsync-border-soft);
  border-radius: 10px;
  background: var(--ghsync-surfaceAlt);
  padding: 14px;
}

.ghsync__connected strong,
.ghsync__locked strong,
.ghsync__sync-summary strong {
  display: block;
  font-size: 13px;
  color: var(--ghsync-title);
}

.ghsync__connected span:not(.ghsync__scope-pill),
.ghsync__locked span:not(.ghsync__scope-pill),
.ghsync__sync-summary span:not(.ghsync__scope-pill) {
  display: block;
  margin-top: 4px;
  color: var(--ghsync-muted);
  font-size: 12px;
  line-height: 1.5;
}

.ghsync__sync-summary > div {
  display: grid;
  gap: 8px;
}

.ghsync__permission-audit {
  display: grid;
  gap: 10px;
  padding: 14px;
  border-radius: 10px;
  border: 1px solid var(--ghsync-border-soft);
  background: var(--ghsync-surfaceAlt);
}

.ghsync__permission-audit--warning {
  border-color: var(--ghsync-warning-border);
  background: var(--ghsync-warning-bg);
}

.ghsync__permission-audit-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.ghsync__permission-audit-header strong,
.ghsync__permission-audit-item strong {
  color: var(--ghsync-title);
  font-size: 13px;
}

.ghsync__permission-audit-list {
  display: grid;
  gap: 10px;
}

.ghsync__permission-audit-item {
  display: grid;
  gap: 4px;
}

.ghsync__permission-audit-item span {
  color: var(--ghsync-muted);
  font-size: 12px;
  line-height: 1.5;
}

.ghsync__permission-audit-item a {
  color: var(--ghsync-title);
  font-size: 12px;
  text-decoration: underline;
}

.ghsync__sync-summary--success {
  border-color: var(--ghsync-success-border);
  background: var(--ghsync-success-bg);
}

.ghsync__sync-summary--success strong,
.ghsync__sync-summary--success span {
  color: var(--ghsync-success-text);
}

.ghsync__sync-summary--danger {
  border-color: var(--ghsync-danger-border);
  background: var(--ghsync-danger-bg);
}

.ghsync__sync-summary--danger strong,
.ghsync__sync-summary--danger span {
  color: var(--ghsync-danger-text);
}

.ghsync__sync-summary--info {
  border-color: var(--ghsync-info-border);
  background: var(--ghsync-info-bg);
}

.ghsync__sync-summary--info strong,
.ghsync__sync-summary--info span {
  color: var(--ghsync-info-text);
}

.ghsync__button-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.ghsync__button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  white-space: nowrap;
  text-decoration: none;
  cursor: pointer;
}

.ghsync__button:disabled {
  cursor: not-allowed;
}

.ghsync__mapping-card,
.ghsync__advanced-card,
.ghsync__schedule-card,
.ghsync__stat {
  border: 1px solid var(--ghsync-border-soft);
  border-radius: 10px;
  background: var(--ghsync-surfaceRaised);
}

.ghsync__mapping-card,
.ghsync__advanced-card {
  display: grid;
  gap: 12px;
  padding: 14px;
}

.ghsync__schedule-card {
  display: grid;
  gap: 12px;
  align-items: start;
  padding: 14px;
  grid-template-columns: minmax(0, 1fr) minmax(180px, 0.8fr);
}

.ghsync__mapping-title strong {
  display: block;
  font-size: 13px;
  color: var(--ghsync-title);
}

.ghsync__mapping-title span {
  display: block;
  margin-top: 4px;
  color: var(--ghsync-muted);
  font-size: 12px;
  line-height: 1.5;
}

.ghsync__existing-projects {
  display: grid;
  gap: 10px;
}

.ghsync__existing-project-card {
  display: grid;
  gap: 10px;
  align-items: start;
  grid-template-columns: minmax(0, 1fr) auto;
}

.ghsync__existing-project-meta {
  display: grid;
  gap: 6px;
}

.ghsync__existing-project-meta strong {
  color: var(--ghsync-title);
  font-size: 13px;
}

.ghsync__existing-project-meta span {
  color: var(--ghsync-muted);
  font-size: 12px;
  line-height: 1.5;
}

.ghsync__existing-project-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.ghsync__mapping-grid {
  display: grid;
  align-items: start;
  gap: 12px;
  grid-template-columns: minmax(0, 1.15fr) minmax(220px, 0.85fr);
}

.ghsync__textarea {
  min-height: 96px;
  padding: 10px 12px;
  resize: vertical;
}

.ghsync__stats {
  display: grid;
  gap: 10px;
  grid-template-columns: repeat(2, minmax(0, 1fr));
}

.ghsync__schedule-meta {
  display: grid;
  gap: 4px;
}

.ghsync__schedule-meta strong {
  font-size: 13px;
  color: var(--ghsync-title);
}

.ghsync__schedule-meta span {
  color: var(--ghsync-muted);
  font-size: 12px;
  line-height: 1.5;
}

.ghsync__stat {
  display: grid;
  gap: 6px;
  padding: 12px;
}

.ghsync__stat--emphasized {
  border-color: var(--ghsync-danger-border);
  background: var(--ghsync-danger-bg);
}

.ghsync__stat span {
  display: block;
  color: var(--ghsync-title);
  font-size: 12px;
  font-weight: 600;
}

.ghsync__stat strong {
  display: block;
  color: var(--ghsync-title);
  font-size: 20px;
  line-height: 1;
}

.ghsync__stat p {
  margin: 0;
  color: var(--ghsync-muted);
  font-size: 11px;
  line-height: 1.5;
}

.ghsync__side-body {
  padding: 16px 18px;
}

.ghsync__check {
  display: grid;
  gap: 6px;
}

.ghsync__check strong {
  font-size: 12px;
  color: var(--ghsync-title);
}

.ghsync__detail-list {
  padding-top: 2px;
}

.ghsync__detail {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--ghsync-border-soft);
}

.ghsync__detail:last-child {
  padding-bottom: 0;
  border-bottom: 0;
}

.ghsync__detail-label {
  color: var(--ghsync-muted);
  font-size: 12px;
}

.ghsync__detail-value {
  color: var(--ghsync-title);
  font-size: 12px;
  text-align: right;
}

@media (max-width: 980px) {
  .ghsync__scope-overview,
  .ghsync__layout,
  .ghsync__schedule-card,
  .ghsync__existing-project-card,
  .ghsync__advanced-card,
  .ghsync__mapping-grid,
  .ghsync__stats {
    grid-template-columns: minmax(0, 1fr);
  }
}

@media (max-width: 640px) {
  .ghsync__header,
  .ghsync__section-head,
  .ghsync__actions,
  .ghsync__section-footer,
  .ghsync__connected,
  .ghsync__locked,
  .ghsync__sync-summary,
  .ghsync__mapping-head,
  .ghsync__check-top {
    align-items: stretch;
    flex-direction: column;
  }

  .ghsync__button-row {
    width: 100%;
  }

  .ghsync__button {
    flex: 1 1 auto;
  }

  .ghsync__detail {
    display: grid;
    gap: 4px;
  }

  .ghsync__detail-value {
    text-align: left;
  }
}

${SHARED_LOADING_STYLES}
${SHARED_PROGRESS_STYLES}
`;
let installedGitHubSyncPluginIdPromise: Promise<string | null> | null = null;

async function resolveCurrentPluginId(pluginId: string | null): Promise<string | null> {
  if (pluginId) {
    return pluginId;
  }

  if (!installedGitHubSyncPluginIdPromise) {
    installedGitHubSyncPluginIdPromise = fetchJson<unknown>('/api/plugins')
      .then((records) => resolveInstalledGitHubSyncPluginId(records))
      .catch(() => null);
  }

  const resolvedPluginId = await installedGitHubSyncPluginIdPromise;
  if (!resolvedPluginId) {
    installedGitHubSyncPluginIdPromise = null;
  }

  return resolvedPluginId;
}

// Paperclip 2026.831 stores plugin config per company, so every read and write needs the company.
function buildPluginConfigUrl(pluginId: string, companyId: string): string {
  return `/api/plugins/${pluginId}/config?companyId=${encodeURIComponent(companyId)}`;
}

async function readRawPluginConfig(pluginId: string, companyId: string): Promise<unknown> {
  const currentConfigResponse = await fetchJson<PluginConfigResponse | null>(buildPluginConfigUrl(pluginId, companyId));
  return currentConfigResponse?.configJson;
}

function getPluginIdFromLocation(): string | null {
  if (typeof window === 'undefined') {
    return null;
  }

  const parts = window.location.pathname.split('/').filter(Boolean);
  const pluginsIndex = parts.indexOf('plugins');
  if (pluginsIndex === -1 || pluginsIndex + 1 >= parts.length) {
    return null;
  }

  return parts[pluginsIndex + 1] ?? null;
}

function getThemeMode(): ThemeMode {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return 'dark';
  }

  const root = document.documentElement;
  const body = document.body;
  const candidates = [root, body].filter((node): node is HTMLElement => Boolean(node));

  for (const node of candidates) {
    const attrTheme = node.getAttribute('data-theme') || node.getAttribute('data-color-mode') || node.getAttribute('data-mode');
    if (attrTheme === 'light' || attrTheme === 'dark') {
      return attrTheme;
    }

    if (node.classList.contains('light')) {
      return 'light';
    }

    if (node.classList.contains('dark')) {
      return 'dark';
    }
  }

  const colorScheme = window.getComputedStyle(body).colorScheme || window.getComputedStyle(root).colorScheme;
  if (colorScheme === 'light' || colorScheme === 'dark') {
    return colorScheme;
  }

  return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

function useResolvedThemeMode(): ThemeMode {
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => getThemeMode());

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      return;
    }

    const matcher = window.matchMedia('(prefers-color-scheme: light)');
    const handleChange = () => {
      setThemeMode(getThemeMode());
    };

    handleChange();
    matcher.addEventListener('change', handleChange);

    const observer = new MutationObserver(handleChange);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'data-theme', 'data-color-mode', 'data-mode']
    });
    observer.observe(document.body, {
      attributes: true,
      attributeFilter: ['class', 'data-theme', 'data-color-mode', 'data-mode']
    });

    return () => {
      matcher.removeEventListener('change', handleChange);
      observer.disconnect();
    };
  }, []);

  return themeMode;
}

function resolveOrCreateCompanySecret(
  companyId: string,
  name: string,
  value: string
): Promise<CompanySecretSummary> {
  return resolveOrCreateCompanySecretRequest(fetchJson, companyId, name, value);
}

function isPluginSecretReferencesDisabledError(error: unknown): boolean {
  return getActionErrorMessage(error, '').toLowerCase().includes('plugin secret references are disabled');
}

const PLUGIN_CONFIG_SECRET_KEY_PATTERN = /secret|token/iu;

function isPlainConfigRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function shouldStripPluginConfigValue(key: string, value: unknown): boolean {
  const normalizedKey = key.replace(/[^a-z0-9]/giu, '').toLowerCase();
  if (PLUGIN_CONFIG_SECRET_KEY_PATTERN.test(normalizedKey)) {
    return true;
  }

  if (!isPlainConfigRecord(value)) {
    return false;
  }

  return value.type === 'secret_ref' || typeof value.secretId === 'string';
}

function stripPluginSecretRefValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => stripPluginSecretRefValue(entry));
  }

  if (!isPlainConfigRecord(value)) {
    return value;
  }

  const nextEntries: Array<readonly [string, unknown]> = [];
  for (const [key, entryValue] of Object.entries(value)) {
    if (shouldStripPluginConfigValue(key, entryValue)) {
      continue;
    }

    const nextValue = stripPluginSecretRefValue(entryValue);
    nextEntries.push([key, nextValue] as const);
  }

  return Object.fromEntries(nextEntries);
}

function stripPluginSecretRefConfig(config: GitHubSyncPluginConfig): GitHubSyncPluginConfig {
  return stripPluginSecretRefValue(config) as GitHubSyncPluginConfig;
}

async function writePluginConfig(pluginId: string, companyId: string, config: GitHubSyncPluginConfig): Promise<void> {
  await fetchJson(`/api/plugins/${pluginId}/config`, {
    method: 'POST',
    body: JSON.stringify({
      companyId,
      configJson: config
    })
  });
}

export async function patchPluginConfig(
  pluginId: string,
  companyId: string,
  patch: GitHubSyncPluginConfigPatch
): Promise<void> {
  if (!companyId) {
    throw new Error('Company context is required to save GitHub Sync plugin config.');
  }

  const rawCurrentConfig = await readRawPluginConfig(pluginId, companyId);
  const currentConfig = normalizePluginConfig(rawCurrentConfig);
  const nextConfig = mergePluginConfig(currentConfig, patch);
  // A legacy row (bare secret-id strings) normalizes to the same bindings the patch produces, so
  // the normalized shapes match even though the stored row still needs upgrading.
  const isLegacySecretRefMigration = hasLegacyPluginSecretRefs(rawCurrentConfig);
  const isNormalizedConfigUnchanged = JSON.stringify(nextConfig) === JSON.stringify(currentConfig);

  // Compare on the normalized shape only when the stored row is already in binding form; otherwise
  // the write is what upgrades the host row and clears `binding_missing`.
  if (!isLegacySecretRefMigration && isNormalizedConfigUnchanged) {
    return;
  }

  try {
    await writePluginConfig(pluginId, companyId, nextConfig);
  } catch (error) {
    if (!isPluginSecretReferencesDisabledError(error)) {
      throw error;
    }

    // Pre-2026.831 hosts reject binding refs, and the bare secret-id strings they already store are
    // the shape they understand. `stripPluginSecretRefConfig` would drop those refs entirely, so
    // when the legacy migration is the only reason for this write, leave the stored row untouched.
    if (isLegacySecretRefMigration && isNormalizedConfigUnchanged) {
      return;
    }

    const safeConfig = stripPluginSecretRefConfig(nextConfig);
    if (JSON.stringify(safeConfig) === JSON.stringify(nextConfig)) {
      throw error;
    }

    await writePluginConfig(pluginId, companyId, safeConfig);
  }
}

function getToneClass(tone: Tone): string {
  switch (tone) {
    case 'success':
      return 'ghsync__badge--success';
    case 'warning':
      return 'ghsync__badge--warning';
    case 'info':
      return 'ghsync__badge--info';
    case 'danger':
      return 'ghsync__badge--danger';
    default:
      return 'ghsync__badge--neutral';
  }
}
const GITHUB_SYNC_SETTINGS_UPDATED_EVENT = 'paperclip-github-plugin:settings-updated';

function getStringValue(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function isUuidLike(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.trim());
}

function humanizeCompanyPrefix(value: string | null | undefined): string | null {
  if (typeof value !== 'string' || !value.trim()) {
    return null;
  }

  const trimmed = value.trim();
  if (isUuidLike(trimmed)) {
    return null;
  }

  return trimmed
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, (character) => character.toUpperCase());
}

function getCompanyLabelFromRecord(record: Record<string, unknown>): string | null {
  const explicitLabel =
    getStringValue(record, 'displayName')
    ?? getStringValue(record, 'name')
    ?? getStringValue(record, 'title');

  if (explicitLabel && !isUuidLike(explicitLabel)) {
    return explicitLabel;
  }

  return humanizeCompanyPrefix(
    getStringValue(record, 'companyPrefix')
    ?? getStringValue(record, 'prefix')
    ?? getStringValue(record, 'slug')
  );
}

async function resolveCompanyScopeLabel(companyId: string, companyPrefix?: string | null): Promise<string | null> {
  try {
    const response = await fetchJson<unknown>(`/api/companies/${companyId}`);
    const record =
      response && typeof response === 'object'
        ? response as Record<string, unknown>
        : null;
    const directLabel = record ? getCompanyLabelFromRecord(record) : null;
    if (directLabel) {
      return directLabel;
    }

    const nestedCompany =
      record?.company && typeof record.company === 'object'
        ? record.company as Record<string, unknown>
        : null;
    const nestedLabel = nestedCompany ? getCompanyLabelFromRecord(nestedCompany) : null;
    if (nestedLabel) {
      return nestedLabel;
    }
  } catch {
    // Best-effort only. Fall through to other resolution paths.
  }

  try {
    const response = await fetchJson<unknown>('/api/companies');
    if (Array.isArray(response)) {
      const matchingCompany = response.find((entry) => {
        if (!entry || typeof entry !== 'object') {
          return false;
        }

        const record = entry as Record<string, unknown>;
        const entryId = getStringValue(record, 'id');
        const entryPrefix =
          getStringValue(record, 'companyPrefix')
          ?? getStringValue(record, 'prefix')
          ?? getStringValue(record, 'slug');

        return entryId === companyId || Boolean(companyPrefix && entryPrefix === companyPrefix);
      });

      if (matchingCompany && typeof matchingCompany === 'object') {
        const label = getCompanyLabelFromRecord(matchingCompany as Record<string, unknown>);
        if (label) {
          return label;
        }
      }
    }
  } catch {
    // Best-effort only. Fall through to the prefix fallback.
  }

  return humanizeCompanyPrefix(companyPrefix);
}

function useResolvedCompanyScopeLabel(companyId: string | null, companyPrefix: string | null): string | null {
  const prefixFallback = humanizeCompanyPrefix(companyPrefix);
  const [companyLabel, setCompanyLabel] = useState<string | null>(prefixFallback);

  useEffect(() => {
    if (!companyId) {
      setCompanyLabel(null);
      return;
    }

    setCompanyLabel(prefixFallback);
    let cancelled = false;

    void (async () => {
      const resolvedLabel = await resolveCompanyScopeLabel(companyId, companyPrefix);
      if (!cancelled) {
        setCompanyLabel(resolvedLabel ?? prefixFallback);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [companyId, companyPrefix, prefixFallback]);

  return companyLabel;
}

function notifyGitHubSyncSettingsChanged(): void {
  if (typeof window === 'undefined') {
    return;
  }

  window.dispatchEvent(new CustomEvent(GITHUB_SYNC_SETTINGS_UPDATED_EVENT));
}

function buildThemeVars(theme: ThemePalette, themeMode: ThemeMode): React.CSSProperties {
  return {
    colorScheme: themeMode,
    ['--ghsync-text' as string]: theme.text,
    ['--ghsync-title' as string]: theme.title,
    ['--ghsync-muted' as string]: theme.muted,
    ['--ghsync-surface' as string]: theme.surface,
    ['--ghsync-surfaceAlt' as string]: theme.surfaceAlt,
    ['--ghsync-surfaceRaised' as string]: theme.surfaceRaised,
    ['--ghsync-border' as string]: theme.border,
    ['--ghsync-border-soft' as string]: theme.borderSoft,
    ['--ghsync-input-bg' as string]: theme.inputBg,
    ['--ghsync-input-border' as string]: theme.inputBorder,
    ['--ghsync-input-text' as string]: theme.inputText,
    ['--ghsync-badge-bg' as string]: theme.badgeBg,
    ['--ghsync-badge-border' as string]: theme.badgeBorder,
    ['--ghsync-badge-text' as string]: theme.badgeText,
    ['--ghsync-primaryBg' as string]: theme.primaryBg,
    ['--ghsync-primaryBorder' as string]: theme.primaryBorder,
    ['--ghsync-primaryText' as string]: theme.primaryText,
    ['--ghsync-secondaryBg' as string]: theme.secondaryBg,
    ['--ghsync-secondaryBorder' as string]: theme.secondaryBorder,
    ['--ghsync-secondaryText' as string]: theme.secondaryText,
    ['--ghsync-dangerBg' as string]: theme.dangerBg,
    ['--ghsync-dangerBorder' as string]: theme.dangerBorder,
    ['--ghsync-dangerText' as string]: theme.dangerText,
    ['--ghsync-danger-bg' as string]: theme.dangerBg,
    ['--ghsync-danger-border' as string]: theme.dangerBorder,
    ['--ghsync-danger-text' as string]: theme.dangerText,
    ['--ghsync-success-bg' as string]: theme.successBg,
    ['--ghsync-success-border' as string]: theme.successBorder,
    ['--ghsync-success-text' as string]: theme.successText,
    ['--ghsync-warning-bg' as string]: theme.warningBg,
    ['--ghsync-warning-border' as string]: theme.warningBorder,
    ['--ghsync-warning-text' as string]: theme.warningText,
    ['--ghsync-info-bg' as string]: theme.infoBg,
    ['--ghsync-info-border' as string]: theme.infoBorder,
    ['--ghsync-info-text' as string]: theme.infoText,
    ['--ghsync-shadow' as string]: theme.shadow
  } as React.CSSProperties;
}

export function GitHubSyncSettingsPage(): React.JSX.Element {
  const hostContext = useHostContext();
  const toast = usePluginToast();
  const pluginIdFromLocation = getPluginIdFromLocation();
  const companyId = hostContext.companyId ?? null;
  const settings = usePluginData<GitHubSyncSettings>(
    'settings.registration',
    companyId ? { companyId } : {}
  );
  const saveRegistration = usePluginAction('settings.saveRegistration');
  const validateToken = usePluginAction('settings.validateToken');
  const ensureGitHubTokenAvailable = usePluginAction('settings.ensureGitHubTokenAvailable');
  const validateGitHubApp = usePluginAction('settings.validateGitHubApp');
  const [submitting, setSubmitting] = useState(false);
  const [showEditor, setShowEditor] = useState(false);
  const [githubAuthMode, setGitHubAuthMode] = useState<'token' | 'app'>('app');
  const [tokenDraft, setTokenDraft] = useState('');
  const [githubAppIdDraft, setGitHubAppIdDraft] = useState('');
  const [githubAppPrivateKeyDraft, setGitHubAppPrivateKeyDraft] = useState('');
  const [githubAppAccountDraft, setGitHubAppAccountDraft] = useState('');
  const githubTokenConfigSyncAttemptRef = useRef<string | null>(null);
  const themeMode = useResolvedThemeMode();
  const companyScopeLabel = useResolvedCompanyScopeLabel(hostContext.companyId, hostContext.companyPrefix);
  const currentCompanyName = companyScopeLabel ?? 'this company';
  const saved = settings.data;
  const accessConfigured = Boolean(saved?.githubTokenConfigured);
  const showForm = Boolean(companyId) && (showEditor || (!settings.loading && !accessConfigured));

  // Token secrets saved by releases before 2026.831 must be mirrored into plugin config once.
  useEffect(() => {
    const secretRef = saved?.githubTokenNeedsConfigSync ? saved.githubTokenConfigSyncRef : undefined;
    if (!companyId || !secretRef) {
      return;
    }

    const attemptKey = `${companyId}:${secretRef}`;
    if (githubTokenConfigSyncAttemptRef.current === attemptKey) {
      return;
    }
    githubTokenConfigSyncAttemptRef.current = attemptKey;

    void (async () => {
      try {
        const pluginId = await resolveCurrentPluginId(pluginIdFromLocation);
        if (!pluginId) {
          throw new Error('Plugin id is required to finish saving the GitHub token into plugin config.');
        }
        await patchPluginConfig(pluginId, companyId, { githubTokenRefs: { [companyId]: secretRef } });
        settings.refresh();
      } catch (error) {
        githubTokenConfigSyncAttemptRef.current = null;
        toast({
          title: 'GitHub token needs reconnection',
          body: getActionErrorMessage(error, 'The saved GitHub token could not be moved into plugin config.'),
          tone: 'error'
        });
      }
    })();
  }, [companyId, pluginIdFromLocation, saved?.githubTokenNeedsConfigSync, saved?.githubTokenConfigSyncRef, settings.refresh, toast]);

  async function handleSaveToken(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!companyId) {
      return;
    }

    setSubmitting(true);
    try {
      const token = tokenDraft.trim();
      if (!token) {
        throw new Error('Enter a GitHub token.');
      }

      const validation = await validateToken({ token }) as TokenValidationResult;
      const pluginId = await resolveCurrentPluginId(pluginIdFromLocation);
      if (!pluginId) {
        throw new Error('Plugin id is required to save the GitHub token.');
      }

      const secretName = `github_sync_${companyId.replace(/[^a-z0-9]+/gi, '_').toLowerCase()}`;
      const secret = await resolveOrCreateCompanySecret(companyId, secretName, token);
      await patchPluginConfig(pluginId, companyId, {
        githubTokenRefs: { [companyId]: secret.id },
        // A saved token replaces GitHub App authentication for this company.
        githubAppsByCompanyId: { [companyId]: null },
        githubAppPrivateKeyRefs: { [companyId]: null }
      });
      await saveRegistration({
        companyId,
        githubTokenRefs: { [companyId]: secret.id },
        githubTokenLogin: validation.login
      });
      try {
        await ensureGitHubTokenAvailable({ companyId, githubTokenRef: secret.id, token });
      } catch (error) {
        toast({
          title: 'GitHub token saved, but the worker could not read it yet',
          body: getActionErrorMessage(error, 'The worker could not verify access to the saved token.'),
          tone: 'error'
        });
      }

      setTokenDraft('');
      setShowEditor(false);
      toast({ title: `Authenticated as ${validation.login}`, body: 'Token saved.', tone: 'success' });
      notifyGitHubSyncSettingsChanged();
      settings.refresh();
    } catch (error) {
      toast({
        title: 'GitHub token could not be saved',
        body: getActionErrorMessage(error, 'GitHub rejected this token.'),
        tone: 'error'
      });
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSaveGitHubApp(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!companyId) {
      return;
    }

    setSubmitting(true);
    try {
      const appId = githubAppIdDraft.trim();
      const privateKey = githubAppPrivateKeyDraft.trim();
      if (!appId || !privateKey) {
        throw new Error('Enter the App ID and paste the App private key.');
      }

      const app = await validateGitHubApp({ appId, privateKey }) as GitHubAppValidationResult;
      const installation = selectGitHubAppInstallation(app.installations, githubAppAccountDraft);
      const pluginId = await resolveCurrentPluginId(pluginIdFromLocation);
      if (!pluginId) {
        throw new Error('Plugin id is required to save the GitHub App.');
      }

      const secretName = `github_sync_app_key_${companyId.replace(/[^a-z0-9]+/gi, '_').toLowerCase()}`;
      const secret = await resolveOrCreateCompanySecret(companyId, secretName, privateKey);
      await patchPluginConfig(pluginId, companyId, {
        githubAppsByCompanyId: {
          [companyId]: { appId: app.appId, installationId: installation.id, slug: app.slug }
        },
        githubAppPrivateKeyRefs: { [companyId]: secret.id }
      });
      await saveRegistration({ companyId, githubTokenLogin: app.login });

      setGitHubAppIdDraft('');
      setGitHubAppPrivateKeyDraft('');
      setGitHubAppAccountDraft('');
      setShowEditor(false);
      toast({
        title: `Authenticated as ${app.login}`,
        body: `GitHub App ${app.name} saved, using its installation on ${installation.account}.`,
        tone: 'success'
      });
      notifyGitHubSyncSettingsChanged();
      settings.refresh();
    } catch (error) {
      toast({
        title: 'GitHub App could not be saved',
        body: getActionErrorMessage(error, 'GitHub rejected these App credentials.'),
        tone: 'error'
      });
    } finally {
      setSubmitting(false);
    }
  }

  const theme = themeMode === 'light' ? LIGHT_PALETTE : DARK_PALETTE;
  const themeVars = buildThemeVars(theme, themeMode);
  const accessTone: Tone = accessConfigured ? 'success' : 'warning';
  const accessLabel = accessConfigured ? 'Connected' : 'Not connected';
  const cancelButton = accessConfigured ? (
    <button
      type="button"
      className={getPluginActionClassName({ variant: 'secondary' })}
      disabled={submitting}
      onClick={() => {
        setShowEditor(false);
        setTokenDraft('');
        setGitHubAppIdDraft('');
        setGitHubAppPrivateKeyDraft('');
        setGitHubAppAccountDraft('');
      }}
    >
      Cancel
    </button>
  ) : null;

  return (
    <div className="ghsync ghsync-settings" style={themeVars}>
      <style>{PAGE_STYLES}</style>

      <section className="ghsync__header">
        <div className="ghsync__header-copy">
          <h2>GitHub settings</h2>
          <p>
            {companyId
              ? 'Agents act on GitHub through this plugin. GitHub App events wake the agents your routes name.'
              : 'Select a company.'}
          </p>
        </div>
        <div className="ghsync__section-head-actions">
          <span className={`ghsync__scope-pill ${companyId ? 'ghsync__scope-pill--company' : 'ghsync__scope-pill--mixed'}`}>
            {companyId ? currentCompanyName : 'No company'}
          </span>
          <span className={`ghsync__badge ${getToneClass(accessTone)}`}>
            <span className="ghsync__badge-dot" aria-hidden="true" />
            {accessLabel}
          </span>
        </div>
      </section>

      <div className="ghsync__layout">
        <section className="ghsync__card">
          {settings.loading && !saved ? (
            <div className="ghsync__loading-inline" aria-live="polite">
              <LoadingSpinner size="sm" />
              <span>Loading saved settings…</span>
            </div>
          ) : null}

          <section className="ghsync__section">
            <div className="ghsync__section-head">
              <div className="ghsync__section-copy">
                <div className="ghsync__section-title-row">
                  <h4>GitHub access</h4>
                </div>
                <p>
                  A GitHub App lets agents act as the App's bot account and write check runs. A personal token acts as
                  the token's owner.
                </p>
              </div>
              <span className={`ghsync__badge ${getToneClass(accessTone)}`}>{accessLabel}</span>
            </div>

            {!companyId ? (
              <div className="ghsync__locked">
                <div>
                  <strong>Company required</strong>
                  <span>Open a company to view or save its GitHub access.</span>
                </div>
                <span className="ghsync__badge ghsync__badge--neutral">Read only</span>
              </div>
            ) : showForm && githubAuthMode === 'app' ? (
              <form className="ghsync__stack" onSubmit={handleSaveGitHubApp}>
                <GitHubAuthModeSwitch mode={githubAuthMode} disabled={submitting} onChange={setGitHubAuthMode} />
                <div className="ghsync__field">
                  <label htmlFor="github-app-id">App ID</label>
                  <input
                    id="github-app-id"
                    className="ghsync__input"
                    type="text"
                    inputMode="numeric"
                    value={githubAppIdDraft}
                    disabled={submitting}
                    onChange={(event) => setGitHubAppIdDraft(event.currentTarget.value)}
                    placeholder="123456"
                    autoComplete="off"
                  />
                </div>
                <div className="ghsync__field">
                  <label htmlFor="github-app-private-key">Private key</label>
                  <textarea
                    id="github-app-private-key"
                    className="ghsync__input"
                    rows={6}
                    value={githubAppPrivateKeyDraft}
                    disabled={submitting}
                    onChange={(event) => setGitHubAppPrivateKeyDraft(event.currentTarget.value)}
                    placeholder="-----BEGIN RSA PRIVATE KEY-----"
                    autoComplete="off"
                    spellCheck={false}
                  />
                  <span>The key is stored as a company secret.</span>
                </div>
                <div className="ghsync__field">
                  <label htmlFor="github-app-account">Installation account (optional)</label>
                  <input
                    id="github-app-account"
                    className="ghsync__input"
                    type="text"
                    value={githubAppAccountDraft}
                    disabled={submitting}
                    onChange={(event) => setGitHubAppAccountDraft(event.currentTarget.value)}
                    placeholder="my-org"
                    autoComplete="off"
                  />
                  <span>Only needed when the App is installed on more than one account.</span>
                </div>
                <div className="ghsync__actions">
                  <div className="ghsync__button-row">
                    {cancelButton}
                    <button
                      type="submit"
                      className={getPluginActionClassName({ variant: 'primary' })}
                      disabled={submitting || !githubAppIdDraft.trim() || !githubAppPrivateKeyDraft.trim()}
                    >
                      <LoadingButtonContent busy={submitting} label="Save GitHub App" busyLabel="Saving…" />
                    </button>
                  </div>
                </div>
              </form>
            ) : showForm ? (
              <form className="ghsync__stack" onSubmit={handleSaveToken}>
                <GitHubAuthModeSwitch mode={githubAuthMode} disabled={submitting} onChange={setGitHubAuthMode} />
                <div className="ghsync__field">
                  <label htmlFor="github-token">GitHub token</label>
                  <input
                    id="github-token"
                    className="ghsync__input"
                    type="password"
                    value={tokenDraft}
                    disabled={submitting}
                    onChange={(event) => setTokenDraft(event.currentTarget.value)}
                    placeholder="ghp_..."
                    autoComplete="new-password"
                  />
                </div>
                <div className="ghsync__actions">
                  <div className="ghsync__button-row">
                    {cancelButton}
                    <button
                      type="submit"
                      className={getPluginActionClassName({ variant: 'primary' })}
                      disabled={submitting || !tokenDraft.trim()}
                    >
                      <LoadingButtonContent busy={submitting} label="Save token" busyLabel="Saving…" />
                    </button>
                  </div>
                </div>
              </form>
            ) : accessConfigured ? (
              <div className="ghsync__connected">
                <div>
                  <strong>{saved?.githubTokenLogin ? `Authenticated as ${saved.githubTokenLogin}` : 'GitHub access ready'}</strong>
                  <span>{`Used by agents in ${currentCompanyName}.`}</span>
                </div>
                <button
                  type="button"
                  className={getPluginActionClassName({ variant: 'secondary' })}
                  onClick={() => setShowEditor(true)}
                >
                  Replace credentials
                </button>
              </div>
            ) : null}
          </section>

          <GitHubEventRoutesSection
            companyId={companyId}
            pluginIdFromLocation={pluginIdFromLocation}
            disabled={submitting}
          />
        </section>
      </div>
    </div>
  );
}

export default GitHubSyncSettingsPage;
