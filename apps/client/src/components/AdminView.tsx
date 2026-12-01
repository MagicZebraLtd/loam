import {
  AdminBootstrapStrategySchema,
  JoinPolicySchema,
  LlmModelsResponseSchema,
  LoamConfigSchema,
  LocaleSchema,
  securityProfilePreset,
  SecurityProfileSchema,
  type AdminBootstrapStrategy,
  type Channel,
  type FeatureFlags,
  type IdentityConfig,
  type JoinPolicy,
  type LlmModelsRequest,
  type LlmModelsResponse,
  type LoamConfig,
  type LoamConfigUpdate,
  type SecurityProfile,
  type User,
} from "@loam/schema";
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";

import { LOCALE_LABELS, errorText, t } from "../i18n";
import type { CatalogKey } from "../i18n/en";
import { configDelta, isEmptyConfigUpdate, rebaseConfig } from "../lib/admin-config";
import { fetchJson, REQUEST_TIMEOUT_MS } from "../lib/api";
import { isPlainClick, useLocation } from "../lib/location";
import { encryptedFetch } from "../lib/transport";
import { requestErrorText } from "../lib/request-errors";
import { AddSyncPeerControl } from "./AddSyncPeerControl";
import { AdminChannelsPanel } from "./AdminChannelsPanel";
import { ConfirmDialog } from "./ConfirmDialog";
import { GettingStartedPanel } from "./GettingStartedPanel";
import { LlmPanel } from "./LlmPanel";
import { MeshPanel } from "./MeshPanel";
import { NodeLinkControl } from "./NodeLinkControl";
import { CardHeader, SwitchRow } from "./ScreenParts";
import { ScreenHeader } from "./ScreenHeader";
import { SyncStatusPanel } from "./SyncStatusPanel";

/** Feature-flag toggle labels, resolved against the active locale at render time. */
function featureFlagLabels(): [keyof FeatureFlags, string][] {
  return [
    ["enablePublicChannels", t("admin.flagPublicChannels")],
    ["enablePrivateChannels", t("admin.flagPrivateChannels")],
    ["enableUserChannels", t("admin.flagUserChannels")],
    ["enableReplies", t("admin.flagReplies")],
    ["enableDMs", t("admin.flagDMs")],
    ["enableReactions", t("admin.flagReactions")],
    ["enableMarkdown", t("admin.flagMarkdown")],
    ["enableAttachments", t("admin.flagAttachments")],
    ["enablePresence", t("admin.flagPresence")],
    ["enableLocationSharing", t("admin.flagLocationSharing")],
  ];
}

/** Who may become the node's first admin, as people read it (the enum values are config identifiers). */
const BOOTSTRAP_STRATEGY_LABEL_KEYS: Record<AdminBootstrapStrategy, CatalogKey> = {
  firstUser: "admin.bootstrapOption.firstUser",
  setupCode: "admin.bootstrapOption.setupCode",
  passphrase: "admin.bootstrapOption.passphrase",
  hostDevice: "admin.bootstrapOption.hostDevice",
  none: "admin.bootstrapOption.none",
};

/** The admin bootstrap strategy's label, resolved against the active locale at render time. */
function bootstrapStrategyLabel(strategy: AdminBootstrapStrategy): string {
  return t(BOOTSTRAP_STRATEGY_LABEL_KEYS[strategy]);
}

/** Identity-permission toggle labels, resolved against the active locale at render time. */
function identityLabels(): [keyof IdentityConfig, string][] {
  return [
    ["allowUserDisplayNameEdit", t("admin.identityDisplayName")],
    ["allowUserAvatarEdit", t("admin.identityAvatarEdit")],
    ["allowUserAvatarUpload", t("admin.identityAvatarUpload")],
    ["allowAdminUserEdit", t("admin.identityAdminEdit")],
  ];
}

/**
 * Human-facing summary of what each security profile enforces, resolved against the active locale at
 * render time. A named profile bundles the access, retention, and kill-switch axes (docs/09);
 * `custom` unlocks them for individual editing. Only the axes LOAM enforces today are described —
 * transport encryption / E2EE are future, which is why `open` and `standard` currently apply the
 * same settings.
 */
function securityProfileLabels(): Record<SecurityProfile, { title: string; summary: string }> {
  return {
    open: { title: t("admin.profileOpenTitle"), summary: t("admin.profileOpenSummary") },
    standard: { title: t("admin.profileStandardTitle"), summary: t("admin.profileStandardSummary") },
    hardened: { title: t("admin.profileHardenedTitle"), summary: t("admin.profileHardenedSummary") },
    custom: { title: t("admin.profileCustomTitle"), summary: t("admin.profileCustomSummary") },
  };
}

/** The three settings a named security profile sets for the admin (docs/09). */
interface ProfileAxes {
  joinPolicy: JoinPolicy;
  retention: LoamConfig["retention"];
  killSwitchEnabled: boolean;
}

/** Read the profile-managed settings out of a config. */
function profileAxes(config: LoamConfig): ProfileAxes {
  return {
    joinPolicy: config.access.joinPolicy,
    retention: { ...config.retention },
    killSwitchEnabled: config.killSwitch.enabled,
  };
}

/**
 * The remembered pre-preset settings carried onto a newer server copy, as `rebaseConfig` carries the draft:
 * a setting the admin hadn't edited (still the old server copy's value) takes the new copy's, so choosing
 * Custom later can't put back a value another admin has replaced since; one the admin had edited stays.
 */
function rebaseProfileAxes(remembered: ProfileAxes, base: LoamConfig, fresh: LoamConfig): ProfileAxes {
  const before = profileAxes(base);
  const after = profileAxes(fresh);
  return {
    joinPolicy: remembered.joinPolicy === before.joinPolicy ? after.joinPolicy : remembered.joinPolicy,
    retention:
      JSON.stringify(remembered.retention) === JSON.stringify(before.retention) ? after.retention : remembered.retention,
    killSwitchEnabled:
      remembered.killSwitchEnabled === before.killSwitchEnabled ? after.killSwitchEnabled : remembered.killSwitchEnabled,
  };
}

/** The admin screen's sections, in page order: the in-page nav's anchors and each section's label. */
function adminSections(): [string, string][] {
  return [
    ["network", t("admin.networkEyebrow")],
    ["access", t("people.accessEyebrow")],
    ["features", t("admin.featuresEyebrow")],
    ["channels", t("admin.channelsEyebrow")],
    ["security", t("settings.securityEyebrow")],
    ["sync", t("admin.nav.sync")],
    ["mesh", t("admin.nav.mesh")],
    ["llm", t("admin.llmEyebrow")],
    ["danger", t("admin.safetyEyebrow")],
  ];
}

/** Scroll the admin body to a section (smoothly unless reduced motion is on) and move focus to it. */
function jumpToSection(key: string): void {
  const target = document.getElementById(`admin-${key}`);
  if (!target) {
    return;
  }
  const behavior = (window.matchMedia?.("(prefers-reduced-motion: no-preference)").matches ?? false) ? "smooth" : "auto";
  // Focus first: moving focus during a smooth scroll cancels the scroll in Chrome.
  target.focus({ preventScroll: true });
  // Scroll ONLY the screen's own scroller. `scrollIntoView` walks every scrollable ancestor, and it will
  // scroll the fixed `.app-frame` (overflow: hidden, still programmatically scrollable) if anything ever
  // gives it overflow — which hid the header and Back button on a phone. The sticky nav is cleared with
  // the section's `scroll-margin-top`, which a manual scroll has to honour by hand.
  const scroller = target.closest<HTMLElement>(".screen-body");
  if (!scroller) {
    target.scrollIntoView({ behavior, block: "start" });
    return;
  }
  const margin = parseFloat(getComputedStyle(target).scrollMarginTop) || 0;
  const top = target.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - margin;
  if (typeof scroller.scrollTo === "function") {
    scroller.scrollTo({ top: Math.max(0, top), behavior });
  } else {
    scroller.scrollTop = Math.max(0, top);
  }
}

/**
 * The section a `/admin?section=<key>` route asks for (the desktop and Android hosts open the assistant this
 * way). The route lives in the fragment, whose start-up readers split on `&`: never name a route query
 * parameter `k`, `a`, `i` or `l` (lib/location.tsx).
 */
function sectionFromQuery(section: string | undefined): string | undefined {
  return adminSections().some(([candidate]) => candidate === section) ? section : undefined;
}

/** The route that opens the admin page at a section. */
function sectionRoute(key: string): string {
  return `/admin?section=${encodeURIComponent(key)}`;
}

/** `GET /api/admin/config`, checked against the shared schema. */
async function fetchAdminConfig(): Promise<LoamConfig> {
  const parsed = LoamConfigSchema.safeParse(await fetchJson<unknown>("/api/admin/config"));
  if (!parsed.success) {
    throw new Error(t("admin.configInvalid"));
  }
  return parsed.data;
}

/**
 * One admin section: a small label heading and its cards. A section whose cards edit node config is a
 * `<form>` (pass `onSubmit`), so Enter in any of its fields saves the configuration, as it always has.
 */
function AdminSection({
  children,
  id,
  label,
  onSubmit,
}: {
  children: ComponentChildren;
  id: string;
  label: string;
  onSubmit?: () => void;
}) {
  const labelId = `admin-${id}-label`;
  return (
    <section aria-labelledby={labelId} className="admin-section" id={`admin-${id}`} tabIndex={-1}>
      <h2 className="section-label" id={labelId}>
        {label}
      </h2>
      {onSubmit ? (
        <form
          className="admin-section-body"
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit();
          }}
        >
          {children}
          {/* Implicit submission (Enter in a field) is ignored by browsers when a form has more than one
              text field and no submit button; the sticky "Save node config" bar sits outside every form.
              `hidden` (display: none) rather than .sr-only: an absolutely positioned control here used the
              fixed .app-frame as its containing block and gave it scrollable overflow. */}
          <button hidden tabIndex={-1} type="submit" />
        </form>
      ) : (
        <div className="admin-section-body">{children}</div>
      )}
    </section>
  );
}

/**
 * Admin-only configuration area: edits node feature flags, identity permissions, LLM settings, and
 * the admin bootstrap strategy via the /api/admin/config endpoints. Client gating is cosmetic —
 * the server enforces admin on every request.
 */
export function AdminView({
  configVersion,
  currentUser,
  joinUrl,
  onChannelRemoved,
  onChannelUpsert,
  onWiped,
}: {
  /** Bumped on every live `configUpdated` event: the config changed somewhere (the host's terminal UI,
   * another admin, a node linking itself), so the form re-reads it and keeps its own unsaved edits. */
  configVersion?: number;
  currentUser: User;
  joinUrl?: string;
  /** Purge a permanently deleted channel from app state + IndexedDB (the WS `channelRemoved` does
   * the same for other clients; calling it directly makes the deleting admin's own purge immediate
   * and socket-independent). */
  onChannelRemoved: (channelId: string) => void;
  onChannelUpsert: (channels: Channel[]) => void;
  onWiped: () => Promise<void>;
}) {
  // The form's draft, and the server's copy it was last brought up to date with. A save sends only what the
  // draft changed from that copy (`configDelta`), and a newer copy is taken in under the unsaved edits
  // (`rebaseConfig`), so nothing changed elsewhere since the page loaded is put back.
  const [adminConfig, setAdminConfig] = useState<LoamConfig>();
  const [savedConfig, setSavedConfig] = useState<LoamConfig>();
  const savedConfigRef = useRef<LoamConfig | undefined>(undefined);
  // What the form held for the profile-managed axes just before a named profile's preset overwrote them, so
  // choosing Custom again puts them back (`setSecurityProfile`). Dropped once a save lands.
  const axesBeforePresetRef = useRef<ProfileAxes | undefined>(undefined);
  const [loadError, setLoadError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const [passphrase, setPassphrase] = useState("");
  const [panicToken, setPanicToken] = useState("");
  const [confirmingWipe, setConfirmingWipe] = useState(false);
  const [firing, setFiring] = useState(false);
  const [fireError, setFireError] = useState<string>();
  // The sections exist only once the config has loaded, so a `?section=<key>` in the route is honoured then.
  // It is taken off the route once honoured, so a host asking for the same section again is a new route.
  const location = useLocation();
  const requestedSection = sectionFromQuery(location.query.section);
  const configLoaded = !!adminConfig;

  useEffect(() => {
    if (!configLoaded || !requestedSection) {
      return;
    }
    location.route(location.path, true);
    requestAnimationFrame(() => jumpToSection(requestedSection));
  }, [configLoaded, location, requestedSection]);

  /** Take in a newer server copy of the config: the draft keeps the admin's unsaved edits on top of it. */
  // Every background read of the config takes a number; only the newest one started may be adopted, so a slow
  // read that began before a change can't land after a newer one and undo it.
  const configReadRef = useRef(0);
  function readServerConfig(): Promise<LoamConfig | undefined> {
    const read = ++configReadRef.current;
    return fetchAdminConfig().then((fresh) => (read === configReadRef.current ? fresh : undefined));
  }

  function adoptServerConfig(fresh: LoamConfig | undefined): void {
    if (!fresh) {
      return;
    }
    const base = savedConfigRef.current;
    savedConfigRef.current = fresh;
    if (axesBeforePresetRef.current && base) {
      axesBeforePresetRef.current = rebaseProfileAxes(axesBeforePresetRef.current, base, fresh);
    }
    setSavedConfig(fresh);
    setAdminConfig((draft) => (draft && base ? rebaseConfig(draft, base, fresh) : fresh));
  }

  // Load the config, and read it again whenever the node says it changed (`configVersion`).
  useEffect(() => {
    if (!currentUser.isAdmin) {
      return;
    }

    let active = true;

    readServerConfig()
      .then((fresh) => {
        if (active && fresh) {
          setLoadError(undefined);
          adoptServerConfig(fresh);
        }
      })
      .catch((error: unknown) => {
        // A failed re-read leaves the loaded form as it is; only the first load has nothing to show.
        if (active && !savedConfigRef.current) {
          setLoadError(requestErrorText(error, t("admin.configLoadError")));
        }
      });

    return () => {
      active = false;
    };
  }, [currentUser.isAdmin, configVersion]);

  async function save(): Promise<void> {
    const base = savedConfigRef.current;
    if (!adminConfig || !base) {
      return;
    }

    setSaving(true);
    setSaved(false);
    setSaveError(undefined);

    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      // Read the node's current config first and carry the draft onto it, so the update is measured against
      // what the node holds now, not what it held when the page loaded (another writer's change may not have
      // reached this page as a `configUpdated` yet). `llm.openai.apiKey` rides only when the admin typed one
      // ("" clears it); the passphrase and panic token come from their own fields.
      // A background read already in flight is older than this one: it must not be adopted after the save.
      configReadRef.current += 1;
      const fresh = await fetchAdminConfig();
      const draft = rebaseConfig(adminConfig, base, fresh);
      const changes = configDelta(draft, fresh);
      const update: LoamConfigUpdate = {
        ...changes,
        ...(passphrase.trim() ? { admin: { ...changes.admin, passphrase: passphrase.trim() } } : {}),
        ...(panicToken.trim() ? { killSwitch: { ...changes.killSwitch, panicToken: panicToken.trim() } } : {}),
      };

      if (isEmptyConfigUpdate(update)) {
        savedConfigRef.current = fresh;
        axesBeforePresetRef.current = undefined;
        setSavedConfig(fresh);
        setAdminConfig(fresh);
        setSaved(true);
        return;
      }

      const response = await encryptedFetch("PATCH", "/api/admin/config", update, {
        signal: controller.signal,
      });
      const payload: unknown = await response.json().catch(() => undefined);

      if (!response.ok) {
        const message = errorText(payload, t("admin.configUpdateFailed", { status: response.status }));
        throw new Error(message);
      }

      const parsed = LoamConfigSchema.safeParse(payload);

      if (!parsed.success) {
        throw new Error(t("admin.configUnrecognised"));
      }

      savedConfigRef.current = parsed.data;
      axesBeforePresetRef.current = undefined;
      setSavedConfig(parsed.data);
      setAdminConfig(parsed.data);
      setPassphrase("");
      setPanicToken("");
      setSaved(true);
    } catch (error) {
      setSaveError(requestErrorText(error, t("admin.configSaveError")));
    } finally {
      window.clearTimeout(timeout);
      setSaving(false);
    }
  }

  function setFeature(key: keyof FeatureFlags, value: boolean): void {
    setAdminConfig((previous) =>
      previous ? { ...previous, features: { ...previous.features, [key]: value } } : previous,
    );
  }

  function setIdentity(key: keyof IdentityConfig, value: boolean): void {
    setAdminConfig((previous) =>
      previous ? { ...previous, identity: { ...previous.identity, [key]: value } } : previous,
    );
  }

  function setOllama(update: Partial<LoamConfig["llm"]["ollama"]>): void {
    setAdminConfig((previous) =>
      previous
        ? { ...previous, llm: { ...previous.llm, ollama: { ...previous.llm.ollama, ...update } } }
        : previous,
    );
  }

  function setOpenAi(update: Partial<LoamConfig["llm"]["openai"]>): void {
    setAdminConfig((previous) =>
      previous
        ? { ...previous, llm: { ...previous.llm, openai: { ...previous.llm.openai, ...update } } }
        : previous,
    );
  }

  /** Ask the node which models a backend offers (the LLM panel's Test button). */
  async function listLlmModels(request: LlmModelsRequest): Promise<LlmModelsResponse> {
    const response = await encryptedFetch("POST", "/api/admin/llm/models", request);
    const parsed = LlmModelsResponseSchema.safeParse(await response.json().catch(() => undefined));
    return parsed.success ? parsed.data : { ok: false, code: "llm_bad_response" };
  }

  function setOnDevice(update: Partial<LoamConfig["llm"]["onDevice"]>): void {
    setAdminConfig((previous) =>
      previous
        ? { ...previous, llm: { ...previous.llm, onDevice: { ...previous.llm.onDevice, ...update } } }
        : previous,
    );
  }

  function setKillSwitch(update: Partial<LoamConfig["killSwitch"]>): void {
    setAdminConfig((previous) =>
      previous ? { ...previous, killSwitch: { ...previous.killSwitch, ...update } } : previous,
    );
  }

  function setMesh(update: Partial<LoamConfig["mesh"]>): void {
    setAdminConfig((previous) =>
      previous ? { ...previous, mesh: { ...previous.mesh, ...update } } : previous,
    );
  }

  /**
   * Switch the security profile. A named profile (open/standard/hardened) is a coherent bundle, so
   * we mirror the server by applying its access/retention/kill-switch axes locally — the form then
   * shows exactly what will be enforced. `custom` unlocks those axes for individual editing and puts back
   * what the form held before a preset overwrote them (else the saved copy's), so an admin who only looked
   * at a profile doesn't save its axes by accident.
   */
  function setSecurityProfile(profile: SecurityProfile): void {
    if (!adminConfig) {
      return;
    }
    const preset = securityProfilePreset(profile);
    if (!preset) {
      const saved = savedConfigRef.current;
      const restored = axesBeforePresetRef.current ?? (saved ? profileAxes(saved) : undefined);
      axesBeforePresetRef.current = undefined;
      setAdminConfig((previous) =>
        previous
          ? {
              ...previous,
              security: { ...previous.security, profile },
              ...(restored
                ? {
                    access: { ...previous.access, joinPolicy: restored.joinPolicy },
                    retention: restored.retention,
                    killSwitch: { ...previous.killSwitch, enabled: restored.killSwitchEnabled },
                  }
                : {}),
            }
          : previous,
      );
      return;
    }
    // Only the first preset in a row is remembered: a second one would remember the first preset's values.
    axesBeforePresetRef.current ??= profileAxes(adminConfig);
    setAdminConfig((previous) => {
      if (!previous) {
        return previous;
      }
      return {
        ...previous,
        security: { ...previous.security, profile },
        access: { ...previous.access, joinPolicy: preset.joinPolicy },
        retention: { messageTtlMs: preset.messageTtlMs ?? undefined },
        killSwitch: { ...previous.killSwitch, enabled: preset.killSwitchEnabled },
      };
    });
  }

  function setJoinPolicy(joinPolicy: JoinPolicy): void {
    setAdminConfig((previous) =>
      previous ? { ...previous, access: { ...previous.access, joinPolicy } } : previous,
    );
  }

  /** Trigger the Emergency Reset once its alertdialog is confirmed, with whatever the admin typed there. */
  async function fireKillSwitch(wipeConfirmText: string): Promise<void> {
    setFiring(true);
    setFireError(undefined);

    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      // The server independently requires { confirm: "wipe" } when requireConfirmation is on, so
      // pass through what the admin actually typed rather than asserting it.
      // The saved setting, not the unsaved form: the node checks what it holds.
      const body = savedConfigRef.current?.killSwitch.requireConfirmation
        ? { confirm: wipeConfirmText.trim() }
        : {};
      const response = await encryptedFetch("POST", "/api/admin/kill-switch", body, {
        signal: controller.signal,
      });

      if (!response.ok) {
        const payload: unknown = await response.json().catch(() => undefined);
        const message = errorText(payload, t("admin.killSwitchFailed", { status: response.status }));
        throw new Error(message);
      }

      // The server also broadcasts a wipe event, but purge directly on HTTP success too so the
      // admin's own browser is cleaned even if its socket is closed (purging twice is harmless).
      await onWiped();
    } catch (error) {
      setFireError(requestErrorText(error, t("admin.killSwitchError")));
      setFiring(false);
    } finally {
      window.clearTimeout(timeout);
    }
  }

  if (!currentUser.isAdmin) {
    return (
      <section className="settings-view">
        <ScreenHeader title={t("people.notAuthorizedTitle")} />
        <div className="screen-body">
          <div className="screen-column">
            <p className="empty-note">{t("admin.notAuthorizedNote")}</p>
          </div>
        </div>
      </section>
    );
  }

  const submitConfig = () => void save();
  const profileLocked = !!adminConfig && adminConfig.security.profile !== "custom";
  const channelsSection = (
    <AdminSection id="channels" label={t("admin.channelsEyebrow")}>
      <AdminChannelsPanel currentUser={currentUser} onChannelRemoved={onChannelRemoved} onChannelUpsert={onChannelUpsert} />
    </AdminSection>
  );

  return (
    <section className="settings-view admin-view">
      <ScreenHeader title={t("admin.title")} />
      <div className="screen-body">
        {adminConfig ? (
          <nav aria-label={t("admin.nav.label")} className="admin-nav">
            <div className="admin-nav-inner">
              {adminSections().map(([key, label]) => (
                <a
                  className={key === "danger" ? "admin-nav-link is-danger" : "admin-nav-link"}
                  href={`#${sectionRoute(key)}`}
                  key={key}
                  onClick={(event) => {
                    if (!isPlainClick(event)) {
                      return;
                    }
                    event.preventDefault();
                    jumpToSection(key);
                  }}
                >
                  {label}
                </a>
              ))}
            </div>
          </nav>
        ) : null}
        <div className="screen-column">
          {loadError ? <p className="notice notice-danger">{loadError}</p> : null}
          {!adminConfig && !loadError ? <p className="form-note">{t("admin.loading")}</p> : null}
          {adminConfig ? (
            <>
              <GettingStartedPanel />

              <AdminSection id="network" label={t("admin.networkEyebrow")} onSubmit={submitConfig}>
                <div className="card">
                  <CardHeader level={3} title={t("admin.identityHeading")} />
                  <label className="field">
                    <span className="field-label">{t("admin.networkName")}</span>
                    <input
                      className="input"
                      disabled={saving}
                      maxLength={80}
                      onInput={(event) =>
                        setAdminConfig((previous) =>
                          previous ? { ...previous, node: { ...previous.node, name: event.currentTarget.value } } : previous,
                        )
                      }
                      value={adminConfig.node.name}
                    />
                    <span className="field-hint">{t("admin.networkNameNote")}</span>
                  </label>
                  <label className="field">
                    <span className="field-label">{t("admin.language")}</span>
                    <select
                      className="select"
                      disabled={saving}
                      onInput={(event) =>
                        setAdminConfig((previous) =>
                          previous
                            ? { ...previous, node: { ...previous.node, locale: LocaleSchema.parse(event.currentTarget.value) } }
                            : previous,
                        )
                      }
                      value={adminConfig.node.locale}
                    >
                      {LocaleSchema.options.map((option) => (
                        <option key={option} value={option}>
                          {LOCALE_LABELS[option]}
                        </option>
                      ))}
                    </select>
                    <span className="field-hint">{t("admin.languageNote")}</span>
                  </label>
                </div>
              </AdminSection>

              <AdminSection id="access" label={t("people.accessEyebrow")} onSubmit={submitConfig}>
                <div className="card">
                  <CardHeader level={3} title={t("admin.bootstrapHeading")} />
                  <label className="field">
                    <span className="field-label">{t("admin.strategy")}</span>
                    <select
                      className="select"
                      disabled={saving}
                      onInput={(event) =>
                        setAdminConfig((previous) =>
                          previous
                            ? {
                                ...previous,
                                admin: {
                                  ...previous.admin,
                                  bootstrap: AdminBootstrapStrategySchema.parse(event.currentTarget.value),
                                },
                              }
                            : previous,
                        )
                      }
                      value={adminConfig.admin.bootstrap}
                    >
                      {AdminBootstrapStrategySchema.options.map((strategy) => (
                        <option key={strategy} value={strategy}>
                          {bootstrapStrategyLabel(strategy)}
                        </option>
                      ))}
                    </select>
                    <span className="field-hint">{t("admin.bootstrapNote")}</span>
                  </label>
                  {adminConfig.admin.bootstrap === "passphrase" ? (
                    <label className="field">
                      <span className="field-label">{t("admin.newPassphrase")}</span>
                      <input
                        autoComplete="off"
                        className="input"
                        disabled={saving}
                        maxLength={256}
                        onInput={(event) => setPassphrase(event.currentTarget.value)}
                        type="password"
                        value={passphrase}
                      />
                    </label>
                  ) : null}
                </div>
              </AdminSection>

              <AdminSection id="features" label={t("admin.featuresEyebrow")} onSubmit={submitConfig}>
                <div className="card">
                  <CardHeader level={3} title={t("admin.messagingHeading")} />
                  <div className="switch-list">
                    {featureFlagLabels().map(([key, label]) => (
                      <SwitchRow
                        checked={adminConfig.features[key]}
                        disabled={saving}
                        key={key}
                        label={label}
                        onChange={(checked) => setFeature(key, checked)}
                      />
                    ))}
                  </div>
                </div>
                <div className="card">
                  <CardHeader level={3} title={t("admin.profilesHeading")} />
                  <div className="switch-list">
                    {identityLabels().map(([key, label]) => (
                      <SwitchRow
                        checked={adminConfig.identity[key]}
                        disabled={saving}
                        key={key}
                        label={label}
                        onChange={(checked) => setIdentity(key, checked)}
                      />
                    ))}
                  </div>
                </div>
              </AdminSection>

              {channelsSection}

              <AdminSection id="security" label={t("settings.securityEyebrow")} onSubmit={submitConfig}>
                <div className="card">
                  <CardHeader level={3} title={t("admin.profileHeading")} />
                  <label className="field">
                    <span className="field-label">{t("admin.posture")}</span>
                    <select
                      className="select"
                      disabled={saving}
                      onInput={(event) => setSecurityProfile(SecurityProfileSchema.parse(event.currentTarget.value))}
                      value={adminConfig.security.profile}
                    >
                      {SecurityProfileSchema.options.map((profile) => (
                        <option key={profile} value={profile}>
                          {securityProfileLabels()[profile].title}
                        </option>
                      ))}
                    </select>
                    <span className="field-hint">{securityProfileLabels()[adminConfig.security.profile].summary}</span>
                  </label>
                  <label className="field">
                    <span className="field-label">{t("admin.whoCanJoin")}</span>
                    <select
                      className="select"
                      disabled={saving || profileLocked}
                      onInput={(event) => setJoinPolicy(JoinPolicySchema.parse(event.currentTarget.value))}
                      value={adminConfig.access.joinPolicy}
                    >
                      <option value="open">{t("admin.joinOpen")}</option>
                      <option value="approval">{t("admin.joinApproval")}</option>
                    </select>
                  </label>
                  {profileLocked ? (
                    <p className="notice">
                      {t("admin.axesManaged", {
                        profile: securityProfileLabels()[adminConfig.security.profile].title,
                        custom: securityProfileLabels().custom.title,
                      })}
                    </p>
                  ) : null}
                </div>
                <div className="card">
                  <CardHeader level={3} title={t("admin.retentionHeading")} />
                  <label className="field">
                    <span className="field-label">{t("admin.retentionLabel")}</span>
                    <input
                      className="input input-narrow"
                      disabled={saving || profileLocked}
                      inputMode="numeric"
                      min={1}
                      onInput={(event) => {
                        const minutes = Number.parseInt(event.currentTarget.value, 10);
                        setAdminConfig((previous) =>
                          previous
                            ? {
                                ...previous,
                                retention: {
                                  messageTtlMs:
                                    Number.isFinite(minutes) && minutes > 0 ? minutes * 60_000 : undefined,
                                },
                              }
                            : previous,
                        );
                      }}
                      type="number"
                      value={
                        adminConfig.retention.messageTtlMs
                          ? String(Math.round(adminConfig.retention.messageTtlMs / 60_000))
                          : ""
                      }
                    />
                    <span className="field-hint">{t("admin.retentionNote")}</span>
                  </label>
                </div>
              </AdminSection>

              <AdminSection id="sync" label={t("admin.nav.sync")} onSubmit={submitConfig}>
                <div className="card">
                  <CardHeader level={3} title={t("admin.syncHeading")} />
                  <SwitchRow
                    checked={adminConfig.sync.enabled}
                    description={t("admin.syncNote")}
                    disabled={saving}
                    label={t("admin.syncEnable")}
                    onChange={(checked) =>
                      setAdminConfig((previous) =>
                        previous ? { ...previous, sync: { ...previous.sync, enabled: checked } } : previous,
                      )
                    }
                  />
                  {adminConfig.sync.enabled ? (
                    <div className="field">
                      <label className="field-label" for="admin-sync-token">
                        {t("admin.syncTokenLabel")}
                      </label>
                      <div className="inline-field">
                        <input
                          autoComplete="off"
                          className="input mono-field"
                          disabled={saving}
                          id="admin-sync-token"
                          maxLength={256}
                          onInput={(event) =>
                            setAdminConfig((previous) =>
                              // Keep the raw value, including "" — an empty string is the explicit "clear the
                              // token" signal the server understands. Mapping "" → undefined would be dropped
                              // by JSON.stringify, so a cleared field would never reach the server and the old
                              // token would silently persist.
                              previous
                                ? { ...previous, sync: { ...previous.sync, token: event.currentTarget.value } }
                                : previous,
                            )
                          }
                          placeholder={t("admin.syncTokenPlaceholder")}
                          type="text"
                          value={adminConfig.sync.token ?? ""}
                        />
                        <button
                          className="btn btn-secondary"
                          disabled={saving}
                          onClick={() => {
                            const bytes = crypto.getRandomValues(new Uint8Array(16));
                            const token = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
                            setAdminConfig((previous) =>
                              previous ? { ...previous, sync: { ...previous.sync, token } } : previous,
                            );
                          }}
                          type="button"
                        >
                          {t("admin.syncTokenGenerate")}
                        </button>
                      </div>
                      <span className="field-hint">{t("admin.syncTokenNote")}</span>
                    </div>
                  ) : null}
                  {savedConfig?.sync.enabled && !savedConfig.sync.token ? (
                    <p className="notice notice-danger">{t("admin.syncOpenWarning")}</p>
                  ) : null}
                  <NodeLinkControl joinUrl={joinUrl} />
                  {adminConfig.sync.peers.length ? (
                    <ul className="list">
                      {adminConfig.sync.peers.map((peer) => (
                        <li className="list-row sync-peer" key={peer.url}>
                          <div className="row-text row-text-first">
                            <strong className="row-title">{peer.label ?? peer.url}</strong>
                            {peer.label ? <span className="row-meta">{peer.url}</span> : null}
                            {peer.transportKey ? (
                              <span className="row-meta peer-key-pinned">🔒 {t("admin.peerKeyPinned")}</span>
                            ) : null}
                          </div>
                          <button
                            className="btn btn-secondary btn-sm"
                            disabled={saving}
                            onClick={() =>
                              setAdminConfig((previous) =>
                                previous
                                  ? {
                                      ...previous,
                                      sync: {
                                        ...previous.sync,
                                        peers: previous.sync.peers.filter((entry) => entry.url !== peer.url),
                                      },
                                    }
                                  : previous,
                              )
                            }
                            type="button"
                          >
                            {t("common.remove")}
                          </button>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="empty-note">{t("admin.noPeers")}</p>
                  )}
                  <AddSyncPeerControl
                    disabled={saving || adminConfig.sync.peers.length >= 16}
                    onAdd={(peer) =>
                      setAdminConfig((previous) =>
                        previous && !previous.sync.peers.some((entry) => entry.url === peer.url)
                          ? { ...previous, sync: { ...previous.sync, peers: [...previous.sync.peers, peer] } }
                          : previous,
                      )
                    }
                  />
                  <p className="form-note">{t("admin.peerChangesNote")}</p>
                  <SyncStatusPanel
                    onReport={(report) => {
                      // A peer the saved copy doesn't know linked itself with a code (or another admin added
                      // one) and no `configUpdated` reached this page: read the config again.
                      const known = new Set(savedConfigRef.current?.sync.peers.map((peer) => peer.url));
                      if (report.peers.some((peer) => !known.has(peer.url))) {
                        void readServerConfig().then(adoptServerConfig, () => undefined);
                      }
                    }}
                  />
                </div>
              </AdminSection>

              <AdminSection id="mesh" label={t("admin.nav.mesh")} onSubmit={submitConfig}>
                <MeshPanel mesh={adminConfig.mesh} onChange={setMesh} saving={saving} />
              </AdminSection>

              <AdminSection id="llm" label={t("admin.llmEyebrow")} onSubmit={submitConfig}>
                <LlmPanel
                  llm={adminConfig.llm}
                  onListModels={listLlmModels}
                  onOllamaChange={setOllama}
                  onOnDeviceChange={setOnDevice}
                  onOpenAiChange={setOpenAi}
                  savedOpenAiBaseUrl={savedConfig?.llm.openai.baseUrl}
                  saving={saving}
                />
              </AdminSection>

              <AdminSection id="danger" label={t("admin.safetyEyebrow")} onSubmit={submitConfig}>
                <div className="card card-danger">
                  <CardHeader level={3} title={t("admin.killSwitchHeading")} />
                  <div className="switch-list">
                    <SwitchRow
                      checked={adminConfig.killSwitch.enabled}
                      disabled={saving || profileLocked}
                      label={t("admin.killSwitchEnable")}
                      onChange={(checked) => setKillSwitch({ enabled: checked })}
                    />
                    <SwitchRow
                      checked={adminConfig.killSwitch.requireConfirmation}
                      disabled={saving || !adminConfig.killSwitch.enabled}
                      label={t("admin.killSwitchRequireConfirm")}
                      onChange={(checked) => setKillSwitch({ requireConfirmation: checked })}
                    />
                  </div>
                  <label className="field">
                    <span className="field-label">{t("admin.panicToken")}</span>
                    <input
                      autoComplete="off"
                      className="input"
                      disabled={saving || !adminConfig.killSwitch.enabled}
                      maxLength={256}
                      onInput={(event) => setPanicToken(event.currentTarget.value)}
                      type="password"
                      value={panicToken}
                    />
                  </label>
                  {/* The reset follows the saved settings: an unsaved switch here changes nothing on the node yet. */}
                  {savedConfig?.killSwitch.enabled ? (
                    <div className="danger-zone">
                      <p>{t("admin.killSwitchWarning")}</p>
                      {savedConfig?.sync.peers.length ? <p>{t("admin.killSwitchLinkedNote")}</p> : null}
                      <div className="card-actions">
                        <button
                          className="btn btn-danger"
                          disabled={firing}
                          onClick={() => {
                            setFireError(undefined);
                            setConfirmingWipe(true);
                          }}
                          type="button"
                        >
                          {firing ? t("settings.wiping") : t("admin.wipeNow")}
                        </button>
                      </div>
                    </div>
                  ) : null}
                </div>
              </AdminSection>

              {/* One Save for every config section above (the channels section acts immediately). Sticky
                  so it stays in reach on a long page; its status line reports the last save. */}
              <div className="save-bar">
                <p aria-live="polite" className={saveError ? "save-bar-status form-error" : "save-bar-status form-note"}>
                  {saveError ?? (saved ? t("admin.saved") : "")}
                </p>
                <button className="btn btn-primary" disabled={saving} onClick={submitConfig} type="button">
                  {saving ? t("common.saving") : t("admin.saveConfig")}
                </button>
              </div>
            </>
          ) : (
            channelsSection
          )}
        </div>
      </div>
      {confirmingWipe && savedConfig ? (
        <ConfirmDialog
          busy={firing}
          busyLabel={t("settings.wiping")}
          confirmLabel={t("admin.wipeNow")}
          confirmWord={savedConfig.killSwitch.requireConfirmation ? "wipe" : undefined}
          confirmWordAfter={t("admin.killSwitchConfirmAfter")}
          confirmWordBefore={t("admin.killSwitchConfirmBefore")}
          error={fireError}
          onCancel={() => setConfirmingWipe(false)}
          onConfirm={(typed) => void fireKillSwitch(typed)}
          title={t("admin.killSwitchHeading")}
        >
          <p>{t("admin.killSwitchWarning")}</p>
          {savedConfig?.sync.peers.length ? <p>{t("admin.killSwitchLinkedNote")}</p> : null}
        </ConfirmDialog>
      ) : null}
    </section>
  );
}
