import type { LoamConfig, User } from "@loam/schema";
import type { VNode } from "preact";
import { render } from "preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LocationProvider } from "../lib/location";
import { AdminView } from "./AdminView";

// AdminView fetches its config on mount through the transport passthrough, which (with no transport
// session) calls the global fetch. Stubbing fetch lets the real request/parse path run against a
// controlled response — the pattern used in ChannelMembersPanel.test.tsx. The AdminChannelsPanel it
// embeds also fetches on mount, so the stub answers both admin GETs.

const mounted: HTMLDivElement[] = [];

const config: LoamConfig = {
  node: { name: "Test Node", locale: "en" },
  identity: {
    allowUserDisplayNameEdit: true,
    allowUserAvatarEdit: true,
    allowUserAvatarUpload: true,
    allowAdminUserEdit: true,
  },
  features: {
    enablePublicChannels: true,
    enablePrivateChannels: true,
    enableUserChannels: true,
    enableReplies: true,
    enableDMs: true,
    enableReactions: true,
    enableMarkdown: true,
    enableAttachments: true,
    enableLocationSharing: true,
    enablePresence: true,
  },
  llm: {
    ollama: { enabled: false, baseUrl: "http://localhost:11434", model: "llama3", botId: "llm.bot", botDisplayName: "Assistant" },
    openai: { enabled: false, baseUrl: "https://openrouter.ai/api/v1", model: "google/gemma", apiKeySet: false },
    onDevice: { enabled: false },
  },
  admin: { bootstrap: "firstUser" },
  killSwitch: { enabled: false, requireConfirmation: true },
  retention: {},
  security: { profile: "custom", transportEncryption: "optional", dbEncryption: "off" },
  access: { joinPolicy: "open" },
  sync: { enabled: false, peers: [], intervalMs: 60_000 },
  mesh: { enabled: false, relay: false, ttlMs: 86_400_000, hopLimit: 8, maxCarried: 1000, maxContacts: 500 },
} as LoamConfig;

const admin: User = {
  id: "user.admin",
  displayName: "Ada Admin",
  type: "human",
  isAdmin: true,
  createdAt: 1,
  ephemeral: true,
};

const member: User = { ...admin, id: "user.member", displayName: "Manny Member", isAdmin: false };

function mount(element: VNode): HTMLDivElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  // AdminView reads its deep-linked section from the route, so mounts get a LocationProvider.
  render(<LocationProvider>{element}</LocationProvider>, container);
  mounted.push(container);
  return container;
}

/** Let Preact run its mount effect (a real timer tick), resolve the stubbed fetch, and re-render. */
async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 150));
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/admin/channels")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify(config), { status: 200 });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const container of mounted) {
    render(null, container);
    container.remove();
  }
  mounted.length = 0;
});

describe("AdminView", () => {
  it("shows a not-authorized note (and no config form) to a non-admin", () => {
    const host = mount(
      <AdminView currentUser={member} onChannelUpsert={() => {}} onWiped={async () => {}} />,
    );

    expect(host.querySelector(".admin-section")).toBeNull();
    expect(host.querySelector(".empty-note")).not.toBeNull();
  });

  it("jumps to the section a /admin?section=<key> route names once the config has loaded, then drops it from the address (the hosts' assistant deep link)", async () => {
    window.history.replaceState(null, "", "/#/admin?section=llm");
    try {
      const host = mount(
        <AdminView currentUser={admin} joinUrl="http://192.168.0.10:3000" onChannelUpsert={() => {}} onWiped={async () => {}} />,
      );
      await flush();
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
      expect(host.querySelector("#admin-llm")).not.toBeNull();
      expect(document.activeElement?.id).toBe("admin-llm");
      expect(window.location.hash).toBe("#/admin");
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  it("loads and renders the config sections for an admin", async () => {
    const host = mount(
      <AdminView currentUser={admin} joinUrl="http://192.168.0.10:3000" onChannelUpsert={() => {}} onWiped={async () => {}} />,
    );
    await flush();

    // The network-name field is seeded from the fetched config.
    const nameInput = host.querySelector("#admin-network form input") as HTMLInputElement;
    expect(nameInput.value).toBe("Test Node");
    // One nav pill per section, each pointing at a section that exists.
    const pills = Array.from(host.querySelectorAll<HTMLAnchorElement>(".admin-nav a"));
    expect(pills.length).toBe(9);
    for (const pill of pills) {
      const section = /^#\/admin\?section=([a-z]+)$/.exec(pill.getAttribute("href")!)?.[1];
      expect(host.querySelector(`#admin-${section}`)).not.toBeNull();
    }
    // The getting-started panel, the embedded channels panel and the save bar are all present.
    expect(host.querySelector(".getting-started")).not.toBeNull();
    expect(host.querySelector("#admin-channels .admin-channel-list, #admin-channels .empty-note")).not.toBeNull();
    expect(host.querySelector(".save-bar button")?.textContent).toBe("Save node config");
    // Feature flags are switches (real checkboxes styled by CSS).
    expect(host.querySelectorAll("#admin-features input.toggle").length).toBeGreaterThan(0);
  });

  it("leaves a modifier click on a section pill to the browser, and handles a plain one itself", async () => {
    const host = mount(
      <AdminView currentUser={admin} joinUrl="http://192.168.0.10:3000" onChannelUpsert={() => {}} onWiped={async () => {}} />,
    );
    await flush();
    const pill = host.querySelector<HTMLAnchorElement>(".admin-nav a")!;
    for (const init of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
      const event = new MouseEvent("click", { bubbles: true, cancelable: true, ...init });
      pill.dispatchEvent(event);
      expect(event.defaultPrevented, JSON.stringify(init)).toBe(false);
    }
    const plain = new MouseEvent("click", { bubbles: true, cancelable: true });
    pill.dispatchEvent(plain);
    expect(plain.defaultPrevented).toBe(true);
  });

  it("labels the admin bootstrap strategies in plain words, not config identifiers", async () => {
    const host = mount(<AdminView currentUser={admin} onChannelUpsert={() => {}} onWiped={async () => {}} />);
    await flush();

    const options = Array.from(host.querySelectorAll<HTMLOptionElement>("#admin-access select option"));
    const labels = Object.fromEntries(options.map((option) => [option.value, option.textContent]));
    expect(labels).toEqual({
      firstUser: "First person to join",
      setupCode: "One-time setup code",
      passphrase: "Passphrase",
      hostDevice: "This device (the host)",
      none: "Nobody",
    });
  });

  /** A stubbed node whose config the test can change "elsewhere"; records every PATCH body. */
  function stubConfigNode(initial: LoamConfig) {
    const node = { config: structuredClone(initial), patches: [] as unknown[] };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/api/admin/channels")) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        if (url.includes("/api/admin/sync")) {
          return new Response(JSON.stringify({ enabled: node.config.sync.enabled, intervalMs: 30_000, peers: [] }), { status: 200 });
        }
        if (url.includes("/api/admin/config") && init?.method === "PATCH") {
          const update = JSON.parse(String(init.body)) as { node?: Partial<LoamConfig["node"]> };
          node.patches.push(update);
          node.config = { ...node.config, node: { ...node.config.node, ...update.node } };
          return new Response(JSON.stringify(node.config), { status: 200 });
        }
        return new Response(JSON.stringify(node.config), { status: 200 });
      }),
    );
    return node;
  }

  function typeName(host: HTMLElement, value: string): void {
    const nameInput = host.querySelector("#admin-network form input") as HTMLInputElement;
    nameInput.value = value;
    nameInput.dispatchEvent(new Event("input", { bubbles: true }));
  }

  it("saves only what the admin changed, so a profile switched elsewhere meanwhile stays (review 2026-11-07 F-041)", async () => {
    const node = stubConfigNode(config);
    const host = mount(<AdminView currentUser={admin} onChannelUpsert={() => {}} onWiped={async () => {}} />);
    await flush();
    typeName(host, "Renamed Node");
    await flush();

    // The host's terminal UI switches the network to Hardened while the page is open.
    node.config = {
      ...node.config,
      security: { ...node.config.security, profile: "hardened", transportEncryption: "required" },
      access: { joinPolicy: "approval" },
      retention: { messageTtlMs: 3_600_000 },
      killSwitch: { ...node.config.killSwitch, enabled: true },
    };
    (host.querySelector(".save-bar button") as HTMLButtonElement).click();
    await flush();

    expect(node.patches).toEqual([{ node: { name: "Renamed Node" } }]);
    expect(node.config.security.profile).toBe("hardened");
    expect((host.querySelector("#admin-security select") as HTMLSelectElement).value).toBe("hardened");
  });

  /** Choose a security profile in the Security section's first select. */
  function chooseProfile(host: HTMLElement, profile: string): void {
    const select = host.querySelector("#admin-security select") as HTMLSelectElement;
    select.value = profile;
    select.dispatchEvent(new Event("input", { bubbles: true }));
  }

  /** What the form shows for the three settings a named profile manages. */
  function profileAxesShown(host: HTMLElement): { join: string; ttlMinutes: string; killSwitch: boolean } {
    const selects = host.querySelectorAll<HTMLSelectElement>("#admin-security select");
    return {
      join: selects[1]!.value,
      ttlMinutes: (host.querySelector('#admin-security input[type="number"]') as HTMLInputElement).value,
      killSwitch: host.querySelectorAll<HTMLInputElement>("#admin-danger input.toggle")[0]!.checked,
    };
  }

  it("puts the form's own settings back when the admin looks at a profile and returns to Custom", async () => {
    const node = stubConfigNode({ ...config, access: { joinPolicy: "approval" }, killSwitch: { enabled: true, requireConfirmation: true } });
    const host = mount(<AdminView currentUser={admin} onChannelUpsert={() => {}} onWiped={async () => {}} />);
    await flush();
    expect(profileAxesShown(host)).toEqual({ join: "approval", ttlMinutes: "", killSwitch: true });

    // Looking at Hardened, then Open, shows what each would enforce.
    chooseProfile(host, "hardened");
    await flush();
    expect(profileAxesShown(host)).toEqual({ join: "approval", ttlMinutes: "60", killSwitch: true });
    chooseProfile(host, "open");
    await flush();
    expect(profileAxesShown(host)).toEqual({ join: "open", ttlMinutes: "", killSwitch: false });

    // Back to Custom: the settings the form held before the first preset.
    chooseProfile(host, "custom");
    await flush();
    expect(profileAxesShown(host)).toEqual({ join: "approval", ttlMinutes: "", killSwitch: true });

    // Saving something else sends only that.
    typeName(host, "Renamed Node");
    await flush();
    (host.querySelector(".save-bar button") as HTMLButtonElement).click();
    await flush();
    expect(node.patches).toEqual([{ node: { name: "Renamed Node" } }]);
  });

  it("keeps an unsaved edit to a profile-managed setting across a look at a profile", async () => {
    stubConfigNode(config);
    const host = mount(<AdminView currentUser={admin} onChannelUpsert={() => {}} onWiped={async () => {}} />);
    await flush();
    const ttl = host.querySelector('#admin-security input[type="number"]') as HTMLInputElement;
    ttl.value = "30";
    ttl.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();

    chooseProfile(host, "hardened");
    await flush();
    chooseProfile(host, "custom");
    await flush();
    expect(profileAxesShown(host)).toEqual({ join: "open", ttlMinutes: "30", killSwitch: false });
  });

  it("returns to Custom with a setting another admin saved while the admin was looking at a profile", async () => {
    const node = stubConfigNode(config);
    const host = mount(<AdminView configVersion={0} currentUser={admin} onChannelUpsert={() => {}} onWiped={async () => {}} />);
    await flush();
    chooseProfile(host, "hardened");
    await flush();

    // Another admin saves a 30-minute limit, and the page takes it in.
    node.config = { ...node.config, retention: { messageTtlMs: 1_800_000 } };
    render(
      <LocationProvider>
        <AdminView configVersion={1} currentUser={admin} onChannelUpsert={() => {}} onWiped={async () => {}} />
      </LocationProvider>,
      host,
    );
    await flush();

    chooseProfile(host, "custom");
    await flush();
    expect(profileAxesShown(host)).toEqual({ join: "open", ttlMinutes: "30", killSwitch: false });
    typeName(host, "Renamed Node");
    await flush();
    (host.querySelector(".save-bar button") as HTMLButtonElement).click();
    await flush();
    expect(node.patches).toEqual([{ node: { name: "Renamed Node" } }]);
  });

  it("uses the saved settings for Custom when the form was loaded under a named profile", async () => {
    const hardened = {
      ...config,
      security: { ...config.security, profile: "hardened" },
      access: { joinPolicy: "approval" },
      retention: { messageTtlMs: 3_600_000 },
      killSwitch: { enabled: true, requireConfirmation: true },
    } as LoamConfig;
    stubConfigNode(hardened);
    const host = mount(<AdminView currentUser={admin} onChannelUpsert={() => {}} onWiped={async () => {}} />);
    await flush();
    chooseProfile(host, "custom");
    await flush();
    expect(profileAxesShown(host)).toEqual({ join: "approval", ttlMinutes: "60", killSwitch: true });
  });

  it("offers the reset, and asks for the typed word, by the saved settings, not unsaved switches", async () => {
    const node = stubConfigNode(config);
    const host = mount(<AdminView currentUser={admin} onChannelUpsert={() => {}} onWiped={async () => {}} />);
    await flush();
    const wipeButton = (): HTMLButtonElement | undefined =>
      Array.from(host.querySelectorAll<HTMLButtonElement>("#admin-danger button")).find((button) => button.textContent === "Wipe this node now");

    // Switching the reset on without saving offers nothing to press: the node would refuse it.
    const enable = host.querySelectorAll<HTMLInputElement>("#admin-danger input.toggle")[0]!;
    enable.checked = true;
    enable.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();
    expect(wipeButton()).toBeUndefined();

    // Saved on with the typed word required; an unsaved switch turning the word off still asks for it.
    node.config = { ...node.config, killSwitch: { enabled: true, requireConfirmation: true } };
    const saved = mount(<AdminView currentUser={admin} onChannelUpsert={() => {}} onWiped={async () => {}} />);
    await flush();
    const requireWord = saved.querySelectorAll<HTMLInputElement>("#admin-danger input.toggle")[1]!;
    requireWord.checked = false;
    requireWord.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();
    Array.from(saved.querySelectorAll<HTMLButtonElement>("#admin-danger button"))
      .find((button) => button.textContent === "Wipe this node now")!
      .click();
    await flush();
    expect(saved.querySelector('[role="alertdialog"] input')).not.toBeNull();
  });

  it("re-reads the config when the node says it changed, keeping the admin's unsaved edits", async () => {
    const node = stubConfigNode(config);
    const host = mount(<AdminView configVersion={0} currentUser={admin} onChannelUpsert={() => {}} onWiped={async () => {}} />);
    await flush();
    typeName(host, "Unsaved Name");
    await flush();

    node.config = { ...node.config, features: { ...node.config.features, enablePresence: false } };
    render(
      <LocationProvider>
        <AdminView configVersion={1} currentUser={admin} onChannelUpsert={() => {}} onWiped={async () => {}} />
      </LocationProvider>,
      host,
    );
    await flush();

    expect((host.querySelector("#admin-network form input") as HTMLInputElement).value).toBe("Unsaved Name");
    const switches = Array.from(host.querySelectorAll<HTMLInputElement>("#admin-features input.toggle"));
    // The feature switches follow `featureFlagLabels` order; presence is the ninth.
    expect(switches[8]?.checked).toBe(false);
    expect(switches[0]?.checked).toBe(true);
  });

  it("warns when sync is on without a token", async () => {
    stubConfigNode({ ...config, sync: { enabled: true, peers: [{ url: "http://192.168.4.30:3000" }], intervalMs: 30_000 } });
    const host = mount(<AdminView currentUser={admin} onChannelUpsert={() => {}} onWiped={async () => {}} />);
    await flush();
    expect(host.querySelector("#admin-sync")?.textContent).toContain("Sync is on without a token");

    stubConfigNode({
      ...config,
      sync: { enabled: true, peers: [{ url: "http://192.168.4.30:3000" }], intervalMs: 30_000, token: "a-shared-sync-token-0123" },
    });
    const guarded = mount(<AdminView currentUser={admin} onChannelUpsert={() => {}} onWiped={async () => {}} />);
    await flush();
    expect(guarded.querySelector("#admin-sync")?.textContent).not.toContain("Sync is on without a token");
  });

  it("tells the admin, before the reset, that a linked network keeps its own copy (review 2026-11-07 F-043)", async () => {
    stubConfigNode({
      ...config,
      killSwitch: { enabled: true, requireConfirmation: true },
      sync: { enabled: true, peers: [{ url: "http://192.168.4.30:3000" }], intervalMs: 30_000, token: "a-shared-sync-token-0123" },
    });
    const host = mount(<AdminView currentUser={admin} onChannelUpsert={() => {}} onWiped={async () => {}} />);
    await flush();
    Array.from(host.querySelectorAll<HTMLButtonElement>("#admin-danger button"))
      .find((button) => button.textContent === "Wipe this node now")!
      .click();
    await flush();

    expect(host.querySelector('[role="alertdialog"]')?.textContent).toContain("they keep their own copy");
  });

  it("confirms the Emergency Reset in an alertdialog that needs the typed word", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/admin/channels")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.includes("/api/admin/kill-switch")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      void init;
      return new Response(JSON.stringify({ ...config, killSwitch: { enabled: true, requireConfirmation: true } }), {
        status: 200,
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const onWiped = vi.fn(async () => {});
    const host = mount(<AdminView currentUser={admin} onChannelUpsert={() => {}} onWiped={onWiped} />);
    await flush();

    const wipeButton = Array.from(host.querySelectorAll<HTMLButtonElement>("#admin-danger button")).find(
      (button) => button.textContent === "Wipe this node now",
    )!;
    wipeButton.click();
    await flush();

    const dialog = host.querySelector('[role="alertdialog"]')!;
    expect(dialog).not.toBeNull();
    const confirm = Array.from(dialog.querySelectorAll<HTMLButtonElement>("button")).find(
      (button) => button.textContent === "Wipe this node now",
    )!;
    // Locked until the word is typed; nothing has been sent.
    expect(confirm.disabled).toBe(true);
    const field = dialog.querySelector("input") as HTMLInputElement;
    field.value = "wipe";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();
    expect(confirm.disabled).toBe(false);

    confirm.click();
    await flush();
    const call = fetchMock.mock.calls.find(([url]) => String(url).includes("/api/admin/kill-switch"));
    expect(call).not.toBeUndefined();
    expect(String((call?.[1] as RequestInit | undefined)?.body)).toContain('"confirm":"wipe"');
    expect(onWiped).toHaveBeenCalledTimes(1);
  });
});
