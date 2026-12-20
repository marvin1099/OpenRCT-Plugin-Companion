import { ConnectionSupervisor, type ConnectionStatus } from "./connection";
import {
  DEFAULT_PORT,
  MutationOutcomeUnknownError,
  ProtocolClient,
  RemoteError,
  validatePort,
  type Operation,
  type RequestParams,
  type TimerApi,
} from "./protocol";
import { installationMatchesSearch, matchInstallationsToLoaded } from "./matching";

const PLUGIN_NAME = "OpenRCT Plugin Companion";
const PLUGIN_VERSION = "1.1.0";
const WINDOW_CLASS = "openrct-plugin-companion";
const TAB_CONTENT_OFFSET = 40;
const PORT_STORAGE_KEY = "openrct-plugin-companion.port";
const SECURITY_NOTICE =
  "Mutations require manager server opt-in (--allow-mutations). Localhost is not authentication; other local processes can connect.";

interface PluginSummary {
  id: string;
  name: string;
  author: string;
  description: string;
  stars: number;
  updated_at: number | null;
  tags: string[];
}

interface InstallOption {
  index: number;
  source_name: string;
  is_release: boolean;
  release_tag: string | null;
  is_archive: boolean;
  destination_name?: string | null;
}

interface InstallationFile {
  source_name: string;
  destination_name: string;
  is_release: boolean;
  release_tag: string | null;
  archive_member_name?: string | null;
  health_status?: string;
}

interface InstallationSummary {
  plugin_id: string;
  name: string;
  author: string;
  installed_at: number;
  remote_updated_at: number | null;
  files: InstallationFile[];
  files_truncated: boolean;
  runtime_names?: string[];
  runtime_names_resolved?: boolean;
}

interface DoctorFile {
  plugin_id: string;
  plugin_name: string;
  file: string;
  status: string;
}

interface DoctorResult {
  healthy: boolean;
  files: DoctorFile[];
  files_truncated: boolean;
  unmanaged_js_files: string[];
  unmanaged_js_files_truncated: boolean;
  unresolved_legacy_count: number;
}

interface CatalogueResult {
  plugins: PluginSummary[];
  truncated: boolean;
}

interface InstalledResult {
  installations: InstallationSummary[];
  truncated: boolean;
}

interface InstallOptionsResult {
  plugin: PluginSummary;
  selection_token: string;
  files: InstallOption[];
  truncated: boolean;
}

interface ManagerStatusResult {
  manager_version: string;
  protocol: string;
  mutations_enabled: boolean;
  operations: string[];
}

type MutationOperation =
  | "plugins.update"
  | "plugins.remove"
  | "companion.ensure";

interface MutationConfirmation {
  title: string;
  target: string;
  files: string[];
  operation: MutationOperation;
  params: RequestParams;
  note?: string;
}

class CompanionApp {
  private port = loadPort();
  private client!: ProtocolClient;
  private supervisor!: ConnectionSupervisor;
  private activeWindow: Window | null = null;
  private confirmationWindow: Window | null = null;
  private pendingInstalledConfirmation: MutationConfirmation | null = null;
  private connectionText = "Not connected";
  private managerStatusText = "Manager status not loaded.";
  private operationText = "Open the companion to connect to the manager.";
  private busy = false;
  private mutationsEnabled = false;
  private statusRequestQueued = false;
  private statusLoadedForConnection = false;
  private reconcileAfterMutationFailure = false;
  private searchText = "";
  private installedSearchText = "";
  private includeRepository = false;
  private plugins: PluginSummary[] = [];
  private selectedPluginIndex = -1;
  private installOptions: InstallOption[] = [];
  private selectedOptionIndex = -1;
  // Ephemeral manager snapshot handle: kept only in memory and never written to sharedStorage.
  private installSelection: { pluginId: string; token: string; includeRepository: boolean } | null = null;
  private installed: InstallationSummary[] = [];
  private selectedInstalledIndex = -1;
  private selectedLoadedOnlyName = "";
  private installedRowEntries: Array<{
    installation: InstallationSummary | null;
    loadedPluginName: string | null;
  }> = [];
  private doctor: DoctorResult | null = null;
  private installedTruncated = false;
  private installedLoaded = false;
  private doctorLoaded = false;

  start(): void {
    this.createClient();
    ui.registerMenuItem(PLUGIN_NAME, () => this.open());
    ui.registerShortcut({
      id: `${WINDOW_CLASS}.search`,
      text: "Search plugin catalogue",
      bindings: ["RETURN"],
      callback: () => this.searchFromKeyboard(),
    });
  }

  private searchFromKeyboard(): void {
    const window = this.activeWindow;
    if (!window || window.tabIndex !== 0 || this.busy) return;
    try {
      const query = window.findWidget<TextBoxWidget>("discover_query");
      if (typeof query.caret !== "number") return;
      void this.searchPlugins();
    } catch {
      // Enter only submits when the catalogue search box is focused.
    }
  }

  private open(): void {
    if (this.activeWindow) {
      this.activeWindow.bringToFront();
      this.supervisor.activate();
      return;
    }

    this.activeWindow = ui.openWindow({
      classification: WINDOW_CLASS,
      width: 450,
      height: 560,
      title: PLUGIN_NAME,
      tabs: [
        { image: "search", widgets: offsetTabWidgets(this.discoverWidgets()) },
        { image: "floppy_disk", widgets: offsetTabWidgets(this.installedWidgets()) },
        { image: "view", widgets: offsetTabWidgets(this.overviewSettingsWidgets()) },
      ],
      onTabChange: () => {
        this.syncWidgets();
        if (
          this.activeWindow?.tabIndex === 1 &&
          (!this.installedLoaded || !this.doctorLoaded)
        ) void this.refreshInstalledAndHealth();
      },
      onClose: () => {
        this.activeWindow = null;
        this.closeConfirmation();
        this.supervisor.deactivate();
      },
    });
    this.supervisor.activate();
    this.syncWidgets();
  }

  private createClient(): void {
    const timers: TimerApi = {
      setTimeout: (callback, delayMs) => context.setTimeout(callback, delayMs),
      clearTimeout: (handle) => context.clearTimeout(handle),
    };
    this.client = new ProtocolClient({
      port: this.port,
      createSocket: () => network.createSocket(),
      timers,
    });
    this.supervisor = new ConnectionSupervisor(this.client, timers, (status, retryInSeconds) => {
      this.onConnectionStatus(status, retryInSeconds);
    });
  }

  private onConnectionStatus(status: ConnectionStatus, retryInSeconds?: number): void {
    switch (status) {
      case "inactive":
        this.connectionText = "Window closed · connection stopped";
        this.statusLoadedForConnection = false;
        this.mutationsEnabled = false;
        break;
      case "connecting":
        this.connectionText = `Connecting to 127.0.0.1:${this.port}…`;
        this.statusLoadedForConnection = false;
        this.mutationsEnabled = false;
        break;
      case "connected":
        this.connectionText = `Connected · 127.0.0.1:${this.port}`;
        this.mutationsEnabled = this.client.negotiated?.capabilities.mutations_enabled === true;
        this.statusRequestQueued = false;
        this.statusLoadedForConnection = false;
        if (this.activeWindow) this.queueManagerStatus();
        break;
      case "retrying":
        this.connectionText = `Manager unavailable · retrying in ${retryInSeconds ?? 1}s`;
        this.statusLoadedForConnection = false;
        this.mutationsEnabled = false;
        this.installOptions = [];
        this.selectedOptionIndex = -1;
        this.installSelection = null;
        break;
    }
    this.syncWidgets();
  }

  private queueManagerStatus(): void {
    if (
      this.statusRequestQueued ||
      this.statusLoadedForConnection ||
      !this.client.connected ||
      this.busy
    ) return;
    this.statusRequestQueued = true;
    void this.execute("manager.status", {}, (result) => {
      const status = asManagerStatus(result);
      if (!status) return;
      this.mutationsEnabled = status.mutations_enabled;
      this.managerStatusText = `Manager ${safeText(status.manager_version)} · protocol ${safeText(status.protocol)}`;
      this.operationText = `Mutations ${status.mutations_enabled ? "enabled" : "disabled"}`;
      this.syncWidgets();
    }).then(() => {
      this.statusRequestQueued = false;
      this.statusLoadedForConnection = this.client.connected;
      if (!this.activeWindow || !this.client.connected) return;
      if (this.reconcileAfterMutationFailure) {
        this.reconcileAfterMutationFailure = false;
        void this.refreshInstalledAndHealth();
      } else if (
        this.activeWindow.tabIndex === 1 &&
        (!this.installedLoaded || !this.doctorLoaded)
      ) {
        void this.refreshInstalledAndHealth();
      }
    });
  }

  private overviewSettingsWidgets(): WidgetDesc[] {
    return [
      group("overview_connection_group", 8, 8, 418, 76, "Connection"),
      label("overview_connection", 18, 30, 396, 18, this.connectionText),
      label("overview_port", 18, 52, 250, 18, `Fixed host: 127.0.0.1 · port ${this.port}`),
      button("settings_port", 286, 48, 140, 26, "Change port…", () => this.promptPort()),
      button("overview_retry", 12, 90, 128, 28, "Connect / retry", () => this.supervisor.retryNow()),
      button("overview_status", 148, 90, 130, 28, "Refresh status", () => this.refreshStatus()),
      group("overview_policy_group", 8, 126, 418, 102, "Security & mutation policy"),
      label("overview_policy", 18, 148, 396, 72, this.policyText(), "left"),
      group("overview_activity_group", 8, 236, 418, 80, "Activity"),
      label("overview_activity", 18, 259, 396, 50, this.operationText, "left"),
      group("settings_install_group", 8, 324, 418, 82, "Companion plugin"),
      label("settings_install", 18, 347, 258, 46,
        "Ensure the manager-pinned release is installed; modified or unmanaged files are preserved.", "left"),
      button("overview_ensure", 286, 366, 140, 26, "Ensure companion…", () =>
        this.confirmEnsure()),
      label("overview_hint", 12, 414, 410, 40,
        "Browse and audit are read-only. Install, update and remove always require a separate confirmation.", "left"),
    ];
  }

  private discoverWidgets(): WidgetDesc[] {
    return [
      textbox("discover_query", 10, 10, 275, 18, this.searchText, 256, (value) => {
        this.searchText = value.slice(0, 256);
      }),
      button("discover_search", 292, 10, 64, 24, "Search", () => this.searchPlugins()),
      button("discover_catalog", 362, 10, 64, 24, "Browse", () => this.loadCatalogue()),
      list("discover_plugins", 10, 42, 416, 300,
        ["Plugin", "Author", "★"], [205, 132, 45],
        this.plugins.map((plugin) => [
          safeText(plugin.name, 256),
          safeText(plugin.author, 256),
          String(plugin.stars),
        ]),
        (row) => this.selectPlugin(row), "both"),
      label("discover_details", 12, 346, 412, 44, this.selectedPluginText(), "left"),
      {
        type: "checkbox",
        name: "discover_repository",
        x: 12, y: 397, width: 180, height: 18,
        text: "Include repository files",
        isChecked: this.includeRepository,
        tooltip: "Optional source files are excluded unless you explicitly select this.",
        onChange: (checked) => {
          this.includeRepository = checked;
          this.installOptions = [];
          this.selectedOptionIndex = -1;
          this.installSelection = null;
          this.syncWidgets();
        },
      },
      button("discover_load_options", 198, 394, 136, 24, "Load install files", () =>
        this.loadInstallOptions()),
      { ...button("discover_cancel_options", 340, 394, 86, 24, "Cancel", () => this.closeInstallOptions()), isVisible: false },
      {
        ...list("discover_options", 10, 422, 416, 40,
        ["Available file", "Source"], [270, 125],
        this.installOptions.map((option) => [
          `#${option.index} · ${safeText(option.destination_name || option.source_name, 512)}`,
          option.is_release ? safeText(option.release_tag || "release", 36) : "repository",
        ]),
        (row) => {
          this.selectedOptionIndex = row;
          this.syncWidgets();
        }, "both"),
        isVisible: false,
      },
      { ...label("discover_option_hint", 12, 422, 412, 30, this.installOptionHint(), "left"), isVisible: false },
      { ...button("discover_install", 250, 454, 176, 26, this.installButtonText(), () =>
        this.installSelected()), isVisible: false },
      label("discover_status", 12, 432, 412, 40, this.operationText, "left"),
    ];
  }

  private installedWidgets(): WidgetDesc[] {
    return [
      textbox("installed_query", 10, 10, 416, 18, this.installedSearchText, 256, (value) => {
        this.installedSearchText = value.slice(0, 256);
        this.selectedInstalledIndex = -1;
        this.pendingInstalledConfirmation = null;
        this.syncWidgets();
      }),
      list("installed_plugins", 10, 38, 416, 320,
        ["Installed plugin", "Loaded", "Health"], [226, 76, 100],
        this.installedRows(),
        (row) => this.selectInstalledPlugin(row)),
      label("installed_selected", 12, 362, 412, 28, this.selectedInstallationText()),
      {
        ...list("installed_files", 10, 394, 416, 40,
        ["Managed file", "Health"], [300, 96],
        this.selectedInstallationFiles(),
        () => undefined),
        isVisible: false,
      },
      { ...label("installed_scope", 12, 438, 412, 36, this.installedScopeText(), "left"), isVisible: false },
      button("installed_refresh", 12, 407, 88, 26, "Refresh", () =>
        this.refreshInstalledAndHealth()),
      button("installed_update_all", 104, 407, 102, 26, "Update all", () =>
        this.updateAllAction()),
      button("installed_update", 210, 407, 108, 26, "Update", () =>
        this.updateAction()),
      button("installed_remove", 322, 407, 104, 26, "Remove", () =>
        this.removeAction()),
      label("installed_status", 12, 439, 412, 28, this.operationText, "left"),
      label("installed_audit", 12, 462, 412, 18, this.healthSummary(), "left"),
      label("installed_unmanaged", 12, 480, 412, 32, this.unmanagedFilesText(), "left"),
    ];
  }

  private async searchPlugins(): Promise<void> {
    await this.execute("plugins.search", {
      query: this.searchText.slice(0, 256),
      limit: 50,
      refresh: false,
    }, (result) => this.acceptCatalogue(result));
  }

  private async loadCatalogue(): Promise<void> {
    await this.execute("plugins.catalog", { limit: 50, refresh: false }, (result) =>
      this.acceptCatalogue(result));
  }

  private acceptCatalogue(result: unknown): void {
    const catalogue = asCatalogue(result);
    if (!catalogue) throw new Error("The manager returned an invalid plugin catalogue.");
    this.plugins = catalogue.plugins;
    this.selectedPluginIndex = -1;
    this.installOptions = [];
    this.selectedOptionIndex = -1;
    this.installSelection = null;
    this.operationText = `${this.plugins.length} plugins loaded${catalogue.truncated ? " · list truncated" : ""}.`;
    this.syncWidgets();
  }

  private async loadInstallOptions(): Promise<void> {
    const plugin = this.selectedPlugin();
    if (!plugin) {
      this.operationText = "Select a plugin from the catalogue first.";
      this.syncWidgets();
      return;
    }
    await this.execute("plugins.install_options", {
      plugin_id: plugin.id,
      include_repository: this.includeRepository,
      refresh: false,
    }, (result) => {
      const options = asInstallOptions(result);
      if (!options || options.plugin.id !== plugin.id) {
        throw new Error("The manager returned invalid install options.");
      }
      this.installOptions = options.files;
      this.selectedOptionIndex = -1;
      this.installSelection = {
        pluginId: plugin.id,
        token: options.selection_token,
        includeRepository: this.includeRepository,
      };
      this.operationText = `${options.files.length} file options loaded for ${safeText(plugin.name)}${options.truncated ? " · list truncated" : ""}.`;
      this.syncWidgets();
    });
  }

  private async refreshStatus(): Promise<void> {
    await this.execute("manager.status", {}, (result) => {
      const status = asManagerStatus(result);
      if (!status) throw new Error("The manager returned an invalid status response.");
      this.mutationsEnabled = status.mutations_enabled;
      this.managerStatusText = `Manager ${safeText(status.manager_version)} · protocol ${safeText(status.protocol)}`;
      this.operationText = `Mutations ${status.mutations_enabled ? "enabled" : "disabled"}`;
      this.syncWidgets();
    });
  }

  private async refreshInstalled(): Promise<void> {
    this.pendingInstalledConfirmation = null;
    await this.execute("plugins.installed", {}, (result) => {
      const installed = asInstalled(result);
      if (!installed) throw new Error("The manager returned an invalid installed list.");
      this.installed = installed.installations;
      this.installedTruncated = installed.truncated;
      this.installedLoaded = true;
      this.selectedInstalledIndex = -1;
      this.operationText = `${this.installed.length} managed installations loaded${installed.truncated ? " · list truncated" : ""}.`;
      this.syncWidgets();
    });
  }

  private async refreshInstalledAndHealth(): Promise<void> {
    await this.refreshInstalled();
    if (this.installedLoaded) await this.refreshDoctor();
  }

  private async refreshDoctor(): Promise<void> {
    await this.execute("plugins.doctor", {}, (result) => {
      const doctor = asDoctor(result);
      if (!doctor) throw new Error("The manager returned an invalid health report.");
      this.doctor = doctor;
      this.doctorLoaded = true;
      this.operationText = doctor.healthy ? "Audit complete · no managed-file issues found." : "Audit complete · review the file statuses below.";
      this.syncWidgets();
    });
  }

  private async execute(
    operation: Operation,
    params: RequestParams,
    onSuccess: (result: unknown) => void,
  ): Promise<void> {
    if (this.busy) return;
    if (!this.client.connected) {
      this.operationText = "Not connected. Keep this window open while it reconnects, or press Connect / retry.";
      this.supervisor.retryNow();
      this.syncWidgets();
      return;
    }
    if (!this.isOperationAvailable(operation)) {
      this.operationText = `The connected manager did not advertise ${operation}.`;
      this.syncWidgets();
      return;
    }

    this.busy = true;
    this.operationText = `${operation} · working…`;
    this.syncWidgets();
    let refreshStaleInstallOptions: { pluginId: string; includeRepository: boolean } | null = null;
    try {
      const result = await this.client.request(operation, params, (message) => {
        this.operationText = `${operation} · ${safeText(message, 256)}`;
        this.syncWidgets();
      });
      onSuccess(result);
    } catch (error) {
      const message = error instanceof Error ? error.message : "The request failed.";
      this.operationText = safeText(message, 512);
      if (error instanceof MutationOutcomeUnknownError) {
        this.reconcileAfterMutationFailure = true;
      }
      if (error instanceof RemoteError && error.code === "STALE_SELECTION" && operation === "plugins.install") {
        const pluginId = params.plugin_id;
        if (typeof pluginId === "string") {
          refreshStaleInstallOptions = {
            pluginId,
            includeRepository:
              this.installSelection?.pluginId === pluginId
                ? this.installSelection.includeRepository
                : this.includeRepository,
          };
          this.installOptions = [];
          this.selectedOptionIndex = -1;
          this.installSelection = null;
          this.operationText = "The file selection changed. Fetching the current install options…";
        }
      }
      if (error instanceof RemoteError && error.code === "MUTATIONS_DISABLED") {
        this.mutationsEnabled = false;
      }
    } finally {
      this.busy = false;
      this.syncWidgets();
      if (refreshStaleInstallOptions && this.client.connected) {
        void this.refreshOptionsFor(
          refreshStaleInstallOptions.pluginId,
          refreshStaleInstallOptions.includeRepository,
        );
      } else if (this.activeWindow && this.client.connected && !this.statusLoadedForConnection) {
        this.queueManagerStatus();
      }
    }
  }

  private isOperationAvailable(operation: Operation): boolean {
    return this.client.negotiated?.capabilities.operations.includes(operation) === true;
  }

  private async refreshOptionsFor(pluginId: string, includeRepository: boolean): Promise<void> {
    await this.execute("plugins.install_options", {
      plugin_id: pluginId,
      include_repository: includeRepository,
      refresh: false,
    }, (result) => {
      const options = asInstallOptions(result);
      if (!options || options.plugin.id !== pluginId) {
        throw new Error("The manager returned invalid refreshed install options.");
      }
      let pluginIndex = this.plugins.findIndex((plugin) => plugin.id === pluginId);
      if (pluginIndex < 0) {
        this.plugins = [options.plugin, ...this.plugins].slice(0, 50);
        pluginIndex = 0;
      }
      if (pluginIndex >= 0) this.selectedPluginIndex = pluginIndex;
      this.includeRepository = includeRepository;
      this.installOptions = options.files;
      this.selectedOptionIndex = -1;
      this.installSelection = { pluginId, token: options.selection_token, includeRepository };
      this.operationText = `Current install options refreshed for ${safeText(options.plugin.name)}. Select a file and confirm again.`;
      this.syncWidgets();
    });
  }

  private selectPlugin(index: number): void {
    if (index < 0 || index >= this.plugins.length) return;
    this.selectedPluginIndex = index;
    this.installOptions = [];
    this.selectedOptionIndex = -1;
    this.installSelection = null;
    this.syncWidgets();
  }

  private closeInstallOptions(): void {
    this.installOptions = [];
    this.selectedOptionIndex = -1;
    this.installSelection = null;
    this.operationText = "Install file selection closed.";
    this.syncWidgets();
  }

  private selectedPlugin(): PluginSummary | null {
    return this.plugins[this.selectedPluginIndex] ?? null;
  }

  private selectedOption(): InstallOption | null {
    return this.installOptions[this.selectedOptionIndex] ?? null;
  }

  private selectedInstallation(): InstallationSummary | null {
    return this.installed[this.selectedInstalledIndex] ?? null;
  }

  private filteredInstallations(): InstallationSummary[] {
    const query = this.installedSearchText.trim().toLocaleLowerCase();
    if (!query) return this.installed;
    return this.installed.filter((installation) =>
      installationMatchesSearch(installation, query));
  }

  private installedRows(): ListViewItem[] {
    const loaded = this.loadedPlugins();
    this.installedRowEntries = [];
    if (loaded === null) {
      return this.filteredInstallations().map((installation) => {
        this.installedRowEntries.push({ installation, loadedPluginName: null });
        return [safeText(installation.name, 110), "unknown", this.installationHealth(installation)];
      });
    }
    const allMatches = matchInstallationsToLoaded(this.installed, loaded);
    const rows = this.filteredInstallations().map((installation) => {
      const installationIndex = this.installed.indexOf(installation);
      this.installedRowEntries.push({ installation, loadedPluginName: null });
      return [
        safeText(installation.name, 110),
        allMatches[installationIndex] >= 0 ? "yes" : "no",
        this.installationHealth(installation),
      ];
    });
    const matched = new Set(allMatches.filter((index) => index >= 0));
    const query = this.installedSearchText.trim().toLocaleLowerCase();
    loaded.forEach((plugin, index) => {
      if (matched.has(index) || (query && !plugin.name.toLocaleLowerCase().includes(query))) return;
      this.installedRowEntries.push({ installation: null, loadedPluginName: plugin.name });
      rows.push([safeText(plugin.name, 110), "yes", "not managed"]);
    });
    return rows;
  }

  private loadedPlugins(): Array<{ name: string }> | null {
    try {
      if (typeof pluginManager === "undefined") return null;
      return pluginManager.plugins.map((plugin) => ({ name: plugin.name }));
    } catch {
      return null;
    }
  }

  private installationHealth(installation: InstallationSummary): string {
    if (!this.doctor) return "not checked";
    const statuses = this.doctor.files
      .filter((file) => file.plugin_id === installation.plugin_id)
      .map((file) => file.status);
    if (statuses.length === 0) return this.doctor.files_truncated ? "partial" : "unknown";
    const issue = statuses.find((status) => status !== "unchanged" && status !== "unverified");
    return issue ? safeText(issue, 24) : "healthy";
  }

  private selectedInstallationFiles(): ListViewItem[] {
    const installation = this.selectedInstallation();
    if (!installation) return [];
    return installation.files.map((file) => {
      const audited = this.doctor?.files.find((item) =>
        item.plugin_id === installation.plugin_id &&
        item.file.toLocaleLowerCase() === file.destination_name.toLocaleLowerCase());
      return [
        safeText(file.destination_name, 120),
        safeText(
          audited?.status ||
            (this.doctor?.files_truncated ? "partial" : file.health_status || "not checked"),
          24,
        ),
      ];
    });
  }

  private selectInstalledPlugin(row: number): void {
    this.pendingInstalledConfirmation = null;
    const entry = this.installedRowEntries[row];
    if (!entry?.installation) {
      this.selectedLoadedOnlyName = entry?.loadedPluginName ?? "";
      this.selectedInstalledIndex = -1;
      this.syncWidgets();
      return;
    }
    this.selectedLoadedOnlyName = "";
    this.selectedInstalledIndex = this.installed.indexOf(entry.installation);
    this.syncWidgets();
  }

  private selectedPluginText(): string {
    const plugin = this.selectedPlugin();
    if (!plugin) {
      return this.plugins.length
        ? "Select a plugin to review its details and request manager-resolved files."
        : "Search or browse the public catalogue. Browsing is read-only.";
    }
    return `${safeText(plugin.name)} · ${safeText(plugin.author)}\n${safeText(plugin.description, 210)}`;
  }

  private installOptionHint(): string {
    const option = this.selectedOption();
    if (option) {
      const name = option.destination_name || option.source_name;
      return `Selected: ${safeText(name, 100)}${option.is_archive ? " · ZIP (manager selects JavaScript members)" : ""}`;
    }
    if (this.installSelection && this.installOptions.length === 0) {
      return "No install files were returned for this plugin.";
    }
    if (this.installOptions.length === 0) return "Load manager-resolved install files; no URL or path is accepted by this plugin.";
    return "Select one file above to install it directly.";
  }

  private installButtonText(): string {
    return this.mutationsEnabled ? "Install selected file" : "Mutations disabled";
  }

  private selectedInstallationText(): string {
    const installation = this.selectedInstallation();
    if (this.selectedLoadedOnlyName) return `${safeText(this.selectedLoadedOnlyName)} · loaded in game, not manager-managed`;
    return installation
      ? `${safeText(installation.name)} · ${safeText(installation.plugin_id)}`
      : this.installedSearchText.trim() && this.filteredInstallations().length === 0
        ? "No installed plugins match this search."
      : this.installed.length
        ? "Select an installation to inspect its manager-owned files. Loaded is matched by plugin name."
        : "Refresh & audit to view manager-owned installations and loaded status.";
  }

  private installedScopeText(): string {
    const pending = this.pendingInstalledConfirmation;
    if (pending) {
      return `${pending.title} · ${safeText(pending.target, 100)}. ${safeText(pending.note ?? "Review the selected plugin and managed files above.", 220)}`;
    }
    const installation = this.selectedInstallation();
    if (!installation) return this.installedTruncated ? "The manager reported that the installation list is truncated." : "";
    return `${installation.files.length} managed file(s)${installation.files_truncated ? " · file list truncated" : ""}. Update/remove affect this plugin ID; modified or shared files are protected by the manager.`;
  }

  private healthSummary(): string {
    if (!this.doctor) return "Run the audit to review managed-file health. This is a read-only operation.";
    return `${this.doctor.healthy ? "Healthy" : "Issues found"} · ${this.doctor.files.length} file checks${this.doctor.files_truncated ? " (truncated)" : ""} · ${this.doctor.unresolved_legacy_count} unresolved legacy item(s)`;
  }

  private unmanagedFilesText(): string {
    if (!this.doctor) return "Not audited yet.";
    const names = this.doctor.unmanaged_js_files.slice(0, 4).map((name) => safeText(name, 64));
    const more = this.doctor.unmanaged_js_files_truncated ? " · more not shown" : "";
    return names.length ? `${names.join(" · ")}${more}` : `None reported${more}`;
  }

  private policyText(): string {
    const state = !this.client?.connected
      ? "Server policy: unavailable until connected"
      : this.mutationsEnabled
      ? "Server policy: mutations ENABLED"
      : "Server policy: mutations disabled (safe read-only mode)";
    return `${state}\n${SECURITY_NOTICE}\nOpenRCT2 sharedStorage stores only your non-secret port preference; no credential is used.`;
  }

  private promptPort(): void {
    ui.showTextInput({
      title: "Manager port",
      description: "Enter a TCP port from 1 to 65535. The host stays fixed at 127.0.0.1. No credential is stored.",
      initialValue: String(this.port),
      maxLength: 5,
      callback: (value) => {
        const normalized = value.trim();
        if (!/^\d{1,5}$/.test(normalized)) {
          ui.showError("Invalid port", "Enter a whole number between 1 and 65535.");
          return;
        }
        const parsed = Number(normalized);
        try {
          this.port = validatePort(parsed);
        } catch {
          ui.showError("Invalid port", "Enter a whole number between 1 and 65535.");
          return;
        }
        context.sharedStorage.set(PORT_STORAGE_KEY, this.port);
        const wasOpen = this.activeWindow !== null;
        this.supervisor.dispose();
        this.client.disconnect();
        this.installed = [];
        this.plugins = [];
        this.installOptions = [];
        this.installSelection = null;
        this.doctor = null;
        this.installedLoaded = false;
        this.doctorLoaded = false;
        this.mutationsEnabled = false;
        this.statusLoadedForConnection = false;
        this.statusRequestQueued = false;
        this.createClient();
        this.connectionText = `Port saved · 127.0.0.1:${this.port}`;
        this.operationText = "Connecting to the configured localhost port…";
        if (wasOpen) this.supervisor.activate();
        this.syncWidgets();
      },
    });
  }

  private installSelected(): void {
    const plugin = this.selectedPlugin();
    const option = this.selectedOption();
    const selection = this.installSelection;
    if (
      !plugin ||
      !option ||
      !selection ||
      selection.pluginId !== plugin.id ||
      !this.mutationsEnabled
    ) return;

    let completed = false;
    void this.execute("plugins.install", {
      plugin_id: plugin.id,
      selection_token: selection.token,
      file_indices: [option.index],
    }, () => {
      completed = true;
      this.operationText = "plugins.install completed. Refresh Installed to review the result.";
      this.syncWidgets();
    }).then(() => {
      if (completed) void this.refreshInstalledAfterMutation();
    });
  }

  private confirmUpdate(): void {
    const installation = this.selectedInstallation();
    if (!installation || !this.mutationsEnabled) return;
    this.pendingInstalledConfirmation = {
      title: "Update managed plugin",
      target: `${installation.name} · ${installation.plugin_id}`,
      files: installation.files.map((file) => file.destination_name),
      operation: "plugins.update",
      params: { plugin_id: installation.plugin_id, refresh: false },
      note: installation.files_truncated
        ? "The manager's displayed file list is truncated. Update targets this plugin ID and can include additional manager-owned files."
        : "The manager applies its safe update rules; local modifications are not force-replaced.",
    };
    this.syncWidgets();
  }

  private confirmUpdateAll(): void {
    if (!this.mutationsEnabled || this.installed.length === 0) return;
    const count = this.installed.length;
    this.pendingInstalledConfirmation = {
      title: "Update all managed plugins",
      target: `${count} manager-managed plugin${count === 1 ? "" : "s"}`,
      files: this.installed.map((installation) => installation.name),
      operation: "plugins.update",
      params: { refresh: false },
      note: "Updates every manager-managed installation, not unmanaged plugins. Modified or shared files remain protected by the manager.",
    };
    this.syncWidgets();
  }

  private confirmRemove(): void {
    const installation = this.selectedInstallation();
    if (!installation || !this.mutationsEnabled) return;
    this.pendingInstalledConfirmation = {
      title: "Remove managed plugin",
      target: `${installation.name} · ${installation.plugin_id}`,
      files: installation.files.map((file) => file.destination_name),
      operation: "plugins.remove",
      params: { plugin_id: installation.plugin_id },
      note: installation.files_truncated
        ? "The manager's displayed file list is truncated. Removal targets this plugin ID; modified, inaccessible or shared files are preserved."
        : "Only manager-owned files whose hashes still match can be removed. Modified, inaccessible or shared files are preserved.",
    };
    this.syncWidgets();
  }

  private updateAction(): void {
    const pending = this.pendingInstalledConfirmation;
    if (pending?.operation === "plugins.update" && !("plugin_id" in pending.params)) {
      this.sendConfirmation(pending);
      return;
    }
    if (pending?.operation === "plugins.update") {
      this.pendingInstalledConfirmation = null;
      this.syncWidgets();
    } else if (pending?.operation === "plugins.remove") {
      this.sendConfirmation(pending);
    } else {
      this.confirmUpdate();
    }
  }

  private updateAllAction(): void {
    const pending = this.pendingInstalledConfirmation;
    if (pending?.operation === "plugins.update" && !("plugin_id" in pending.params)) {
      this.pendingInstalledConfirmation = null;
      this.syncWidgets();
    } else if (!pending) {
      this.confirmUpdateAll();
    }
  }

  private removeAction(): void {
    const pending = this.pendingInstalledConfirmation;
    if (pending?.operation === "plugins.remove") {
      this.pendingInstalledConfirmation = null;
      this.syncWidgets();
    } else if (pending?.operation === "plugins.update") {
      this.sendConfirmation(pending);
    } else {
      this.confirmRemove();
    }
  }

  private confirmEnsure(): void {
    if (!this.mutationsEnabled) {
      this.operationText = "The manager has not enabled mutations. Ensure requires explicit server opt-in.";
      this.syncWidgets();
      return;
    }
    this.showConfirmation({
      title: "Ensure companion plugin",
      target: "marvin1099/OpenRCT-Plugin-Companion · manager-pinned release source",
      files: ["The manager resolves and stages the companion's managed JavaScript files."],
      operation: "companion.ensure",
      params: { refresh: false },
      note: "Unmanaged files and locally modified managed files are preserved.",
    });
  }

  private showConfirmation(confirmation: MutationConfirmation): void {
    if (!this.mutationsEnabled || this.busy) return;
    if (this.confirmationWindow) {
      this.confirmationWindow.bringToFront();
      return;
    }
    const fileRows = confirmation.files.length
      ? confirmation.files.map((file) => [safeText(file, 512)])
      : [["No manager-owned file names were returned."]];
    const detailLines = [
      `Target: ${safeText(confirmation.target, 512)}`,
      `${confirmation.files.length} listed file(s)`,
      confirmation.note ? safeText(confirmation.note, 240) : "",
      "Review the scope below before confirming.",
    ].filter(Boolean);

    this.confirmationWindow = ui.openWindow({
      classification: `${WINDOW_CLASS}-confirm`,
      width: 420,
      height: 405,
      title: confirmation.title,
      widgets: [
        group("confirm_target_group", 8, 8, 394, 78, "Target & scope"),
        label("confirm_target", 18, 30, 374, 50, detailLines.join("\n"), "left"),
        list("confirm_files", 10, 94, 390, 160, ["Target / selected filename"], [366], fileRows, () => undefined, "both"),
        group("confirm_warning_group", 8, 262, 394, 74, "Security reminder"),
        label("confirm_warning", 18, 284, 374, 42,
          "The manager reports mutations enabled. Localhost is not authentication; this confirmation is not a security boundary.", "left"),
        button("confirm_cancel", 12, 350, 130, 28, "Cancel", () => this.closeConfirmation()),
        button("confirm_send", 254, 350, 148, 28, "Confirm & send", () => {
          this.closeConfirmation();
          this.sendConfirmation(confirmation);
        }),
      ],
      onClose: () => {
        this.confirmationWindow = null;
      },
    });
  }

  private sendConfirmation(confirmation: MutationConfirmation): void {
    this.pendingInstalledConfirmation = null;
    if (!this.client.connected || !this.mutationsEnabled) {
      this.operationText = this.client.connected
        ? "The manager has not enabled mutations. No request was sent."
        : "Manager disconnected. No request was sent; reconnect before confirming.";
      this.supervisor.retryNow();
      this.syncWidgets();
      return;
    }
    let completed = false;
    void this.execute(confirmation.operation, confirmation.params, () => {
      completed = true;
      this.operationText = `${confirmation.operation} completed. Refresh Installed to review the result.`;
      this.syncWidgets();
    }).then(() => {
      if (completed && confirmation.operation !== "companion.ensure") {
        void this.refreshInstalledAfterMutation();
      }
    });
  }

  private closeConfirmation(): void {
    const window = this.confirmationWindow;
    this.confirmationWindow = null;
    window?.close();
  }

  private async refreshInstalledAfterMutation(): Promise<void> {
    await this.refreshInstalledAndHealth();
  }

  private syncWidgets(): void {
    const window = this.activeWindow;
    if (!window) return;
    const setText = (name: string, value: string) => {
      try {
        const widget = window.findWidget<LabelWidget>(name);
        widget.text = value;
      } catch {
        // The target may be on a different tab, whose widgets are not instantiated yet.
      }
    };
    const setButton = (name: string, disabled: boolean, text?: string) => {
      try {
        const widget = window.findWidget<ButtonWidget>(name);
        widget.isDisabled = disabled;
        if (text !== undefined) widget.text = text;
      } catch {
        // See setText: only the current tab is guaranteed to be present.
      }
    };
    const setList = (name: string, items: ListViewItem[]) => {
      try {
        window.findWidget<ListViewWidget>(name).items = items;
      } catch {
        // See setText.
      }
    };
    const setCheckbox = (name: string, checked: boolean) => {
      try {
        window.findWidget<CheckboxWidget>(name).isChecked = checked;
      } catch {
        // See setText.
      }
    };
    const setListDisabled = (name: string, disabled: boolean) => {
      try {
        window.findWidget<ListViewWidget>(name).isDisabled = disabled;
      } catch {
        // See setText.
      }
    };

    setText("overview_connection", this.connectionText);
    setText("overview_port", `Fixed host: 127.0.0.1 · port ${this.port}`);
    setText("overview_policy", this.policyText());
    setText("overview_activity", `${this.managerStatusText}\n${this.operationText}`);
    setText("discover_details", this.selectedPluginText());
    setText("discover_option_hint", this.installOptionHint());
    setText("discover_status", this.operationText);
    setText("installed_selected", this.selectedInstallationText());
    setText("installed_scope", this.installedScopeText());
    setText(
      "installed_status",
      this.pendingInstalledConfirmation
        ? "Review the selected plugin and files above, then confirm or cancel."
        : this.operationText,
    );
    setText("installed_audit", this.healthSummary());
    setText("installed_unmanaged", this.unmanagedFilesText());
    setList("discover_plugins", this.plugins.map((plugin) => [
      safeText(plugin.name, 96),
      safeText(plugin.author, 64),
      String(plugin.stars),
    ]));
    setList("discover_options", this.installOptions.map((option) => [
      `#${option.index} · ${safeText(option.destination_name || option.source_name, 512)}`,
      option.is_release ? safeText(option.release_tag || "release", 36) : "repository",
    ]));
    setList("installed_plugins", this.installedRows());
    setList("installed_files", this.selectedInstallationFiles());
    setCheckbox("discover_repository", this.includeRepository);
    const selected = this.selectedOption();
    setButton("discover_install", !this.mutationsEnabled || !this.isOperationAvailable("plugins.install") || this.busy || !selected, this.installButtonText());
    setButton("overview_ensure", !this.mutationsEnabled || !this.isOperationAvailable("companion.ensure") || this.busy);
    const pendingOperation = this.pendingInstalledConfirmation?.operation;
    const pendingUpdateAll = pendingOperation === "plugins.update" &&
      !("plugin_id" in this.pendingInstalledConfirmation!.params);
    const updateIsConfirm = pendingOperation === "plugins.remove";
    const removeIsConfirm = pendingOperation === "plugins.update";
    setButton(
      "installed_update_all",
      this.busy ||
        (pendingOperation !== undefined &&
          !(pendingUpdateAll && pendingOperation === "plugins.update")) ||
        (!pendingOperation &&
          (!this.mutationsEnabled ||
            !this.isOperationAvailable("plugins.update") ||
            this.installed.length === 0)),
      pendingUpdateAll ? "Cancel" : "Update all",
    );
    setButton(
      "installed_update",
      this.busy ||
        (pendingUpdateAll
          ? !this.isOperationAvailable("plugins.update")
          : pendingOperation !== "plugins.update" &&
          (pendingOperation ? !this.isOperationAvailable("plugins.remove") :
            !this.mutationsEnabled || !this.isOperationAvailable("plugins.update") || !this.selectedInstallation())),
      pendingUpdateAll
        ? "Confirm update all"
        : pendingOperation === "plugins.update" ? "Cancel" : updateIsConfirm ? "Confirm remove" : "Update",
    );
    setButton(
      "installed_remove",
      this.busy ||
        (pendingUpdateAll ||
          (pendingOperation !== "plugins.remove" &&
          (pendingOperation ? !this.isOperationAvailable("plugins.update") :
            !this.mutationsEnabled || !this.isOperationAvailable("plugins.remove") || !this.selectedInstallation()))),
      pendingOperation === "plugins.remove" ? "Cancel" : removeIsConfirm ? "Confirm update" : "Remove",
    );
    setButton("discover_search", this.busy || !this.isOperationAvailable("plugins.search"));
    setButton("discover_catalog", this.busy || !this.isOperationAvailable("plugins.catalog"));
    setButton("discover_load_options", this.busy || !this.selectedPlugin() || !this.isOperationAvailable("plugins.install_options"));
    setButton("discover_cancel_options", this.busy);
    setButton("overview_status", this.busy || !this.isOperationAvailable("manager.status"));
    setButton(
      "installed_refresh",
      this.busy ||
        !this.isOperationAvailable("plugins.installed") ||
        !this.isOperationAvailable("plugins.doctor"),
    );
    setButton("settings_port", this.busy);
    setListDisabled("discover_plugins", this.busy);
    setListDisabled("discover_options", this.busy);
    setListDisabled("installed_plugins", this.busy);
    this.syncDiscoverLayout(window);
    this.syncInstalledLayout(window);
  }

  private syncDiscoverLayout(window: Window): void {
    const optionsLoaded = this.installSelection !== null;
    const optionCount = this.installOptions.length;
    const optionListHeight = optionCount > 0 ? Math.min(110, 28 + optionCount * 17) : 0;
    const pluginListHeight = optionsLoaded && optionCount > 0 ? 245 - optionListHeight : 300;
    const detailsY = 42 + pluginListHeight + 4;
    const controlsY = detailsY + 48;
    const optionsY = controlsY + 28;
    const hintY = optionsLoaded
      ? optionsY + (optionListHeight > 0 ? optionListHeight + 4 : 0)
      : optionsY;
    const installY = hintY + 32;
    const statusY = optionsLoaded
      ? optionCount > 0 ? installY + 30 : hintY + 32
      : controlsY + 38;

    setWidgetGeometry(window, "discover_plugins", 10, 42, 416, pluginListHeight);
    setWidgetGeometry(window, "discover_details", 12, detailsY, 412, 44);
    setWidgetGeometry(window, "discover_repository", 12, controlsY + 3, 180, 18);
    setWidgetGeometry(window, "discover_load_options", 198, controlsY, 136, 24);
    setWidgetGeometry(window, "discover_cancel_options", 340, controlsY, 86, 24, optionsLoaded);
    setWidgetGeometry(
      window,
      "discover_options",
      10,
      optionsY,
      416,
      Math.max(40, optionListHeight),
      optionsLoaded && optionCount > 0,
    );
    setWidgetGeometry(window, "discover_option_hint", 12, hintY, 412, 30, optionsLoaded);
    setWidgetGeometry(window, "discover_install", 250, installY, 176, 26, optionsLoaded && optionCount > 0);
    setWidgetGeometry(window, "discover_status", 12, statusY, 412, optionsLoaded && optionCount === 0 ? 20 : 40);
  }

  private syncInstalledLayout(window: Window): void {
    const installation = this.selectedInstallation();
    const fileCount = installation?.files.length ?? 0;
    const filesHeight = installation
      ? Math.min(128, Math.max(34, 24 + Math.min(fileCount, 6) * 18))
      : 0;
    const pluginListHeight = installation ? Math.max(100, 294 - filesHeight) : 320;
    const selectedY = 38 + pluginListHeight + 4;
    const selectedHeight = installation ? 18 : 28;
    const filesY = selectedY + selectedHeight + 4;
    const scopeY = filesY + filesHeight + 4;

    setWidgetGeometry(window, "installed_plugins", 10, 38, 416, pluginListHeight);
    setWidgetGeometry(window, "installed_selected", 12, selectedY, 412, selectedHeight);
    setWidgetGeometry(window, "installed_files", 10, filesY, 416, Math.max(34, filesHeight), installation !== null);
    setWidgetGeometry(window, "installed_scope", 12, scopeY, 412, 36, installation !== null);
  }
}

function setWidgetGeometry(
  window: Window,
  name: string,
  x: number,
  y: number,
  width: number,
  height: number,
  isVisible = true,
): void {
  try {
    const widget = window.findWidget<Widget>(name);
    widget.x = x;
    widget.y = y + TAB_CONTENT_OFFSET;
    widget.width = width;
    widget.height = height;
    widget.isVisible = isVisible;
  } catch {
    // The target may be on a different tab, whose widgets are not instantiated yet.
  }
}

function group(name: string, x: number, y: number, width: number, height: number, text: string): GroupBoxDesc {
  return { type: "groupbox", name, x, y, width, height, text };
}

function offsetTabWidgets(widgets: WidgetDesc[]): WidgetDesc[] {
  return widgets.map((widget) => ({ ...widget, y: widget.y + TAB_CONTENT_OFFSET }));
}

function label(
  name: string,
  x: number,
  y: number,
  width: number,
  height: number,
  text: string,
  textAlign: TextAlignment = "left",
): LabelDesc {
  return { type: "label", name, x, y, width, height, text, textAlign };
}

function button(name: string, x: number, y: number, width: number, height: number, text: string, onClick: () => void): ButtonDesc {
  return { type: "button", name, x, y, width, height, text, onClick };
}

function textbox(
  name: string,
  x: number,
  y: number,
  width: number,
  height: number,
  text: string,
  maxLength: number,
  onChange: (text: string) => void,
): TextBoxDesc {
  return { type: "textbox", name, x, y, width, height, text, maxLength, onChange };
}

function list(
  name: string,
  x: number,
  y: number,
  width: number,
  height: number,
  headers: string[],
  widths: number[],
  items: ListViewItem[],
  onClick: (row: number, column: number) => void,
  scrollbars: ScrollbarType = "vertical",
): ListViewDesc {
  return {
    type: "listview",
    name,
    x,
    y,
    width,
    height,
    scrollbars,
    isStriped: true,
    showColumnHeaders: true,
    canSelect: true,
    columns: headers.map((header, index) => ({
      header,
      width: widths[index],
      ratioWidth: 0,
      minWidth: widths[index],
      maxWidth: widths[index],
    })),
    items,
    onClick,
  };
}

function loadPort(): number {
  const saved = context.sharedStorage.get<number>(PORT_STORAGE_KEY, DEFAULT_PORT);
  try {
    return validatePort(saved);
  } catch {
    return DEFAULT_PORT;
  }
}

function asCatalogue(value: unknown): CatalogueResult | null {
  if (!isRecord(value) || !Array.isArray(value.plugins) || typeof value.truncated !== "boolean") return null;
  const plugins = value.plugins.filter(isPluginSummary);
  if (plugins.length !== value.plugins.length) return null;
  return { plugins, truncated: value.truncated };
}

function asInstalled(value: unknown): InstalledResult | null {
  if (!isRecord(value) || !Array.isArray(value.installations) || typeof value.truncated !== "boolean") return null;
  const installations = value.installations.filter(isInstallationSummary);
  if (installations.length !== value.installations.length) return null;
  return { installations, truncated: value.truncated };
}

function asInstallOptions(value: unknown): InstallOptionsResult | null {
  if (
    !isRecord(value) ||
    !isPluginSummary(value.plugin) ||
    typeof value.selection_token !== "string" ||
    value.selection_token.length < 1 ||
    value.selection_token.length > 64 ||
    !/^[A-Za-z0-9_-]+$/.test(value.selection_token) ||
    !Array.isArray(value.files) ||
    typeof value.truncated !== "boolean"
  ) return null;
  const files = value.files.filter(isInstallOption);
  if (files.length !== value.files.length) return null;
  return {
    plugin: value.plugin,
    selection_token: value.selection_token,
    files,
    truncated: value.truncated,
  };
}

function asDoctor(value: unknown): DoctorResult | null {
  if (
    !isRecord(value) ||
    typeof value.healthy !== "boolean" ||
    !Array.isArray(value.files) ||
    typeof value.files_truncated !== "boolean" ||
    !Array.isArray(value.unmanaged_js_files) ||
    typeof value.unmanaged_js_files_truncated !== "boolean" ||
    typeof value.unresolved_legacy_count !== "number"
  ) return null;
  const files = value.files.filter(isDoctorFile);
  if (files.length !== value.files.length || value.unmanaged_js_files.some((name) => typeof name !== "string")) return null;
  return {
    healthy: value.healthy,
    files,
    files_truncated: value.files_truncated,
    unmanaged_js_files: value.unmanaged_js_files as string[],
    unmanaged_js_files_truncated: value.unmanaged_js_files_truncated,
    unresolved_legacy_count: value.unresolved_legacy_count,
  };
}

function asManagerStatus(value: unknown): ManagerStatusResult | null {
  if (
    !isRecord(value) ||
    typeof value.manager_version !== "string" ||
    typeof value.protocol !== "string" ||
    typeof value.mutations_enabled !== "boolean" ||
    !Array.isArray(value.operations) ||
    value.operations.some((operation) => typeof operation !== "string")
  ) return null;
  return value as unknown as ManagerStatusResult;
}

function isPluginSummary(value: unknown): value is PluginSummary {
  return isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.name === "string" &&
    typeof value.author === "string" &&
    typeof value.description === "string" &&
    typeof value.stars === "number" &&
    (typeof value.updated_at === "number" || value.updated_at === null) &&
    Array.isArray(value.tags) &&
    value.tags.every((tag) => typeof tag === "string");
}

function isInstallOption(value: unknown): value is InstallOption {
  return isRecord(value) &&
    typeof value.index === "number" &&
    typeof value.source_name === "string" &&
    typeof value.is_release === "boolean" &&
    (typeof value.release_tag === "string" || value.release_tag === null) &&
    typeof value.is_archive === "boolean" &&
    (value.destination_name === undefined || typeof value.destination_name === "string" || value.destination_name === null);
}

function isInstallationSummary(value: unknown): value is InstallationSummary {
  return isRecord(value) &&
    typeof value.plugin_id === "string" &&
    typeof value.name === "string" &&
    typeof value.author === "string" &&
    typeof value.installed_at === "number" &&
    (typeof value.remote_updated_at === "number" || value.remote_updated_at === null) &&
    Array.isArray(value.files) &&
    value.files.every(isInstallationFile) &&
    typeof value.files_truncated === "boolean" &&
    (value.runtime_names === undefined ||
      (Array.isArray(value.runtime_names) && value.runtime_names.every((name) => typeof name === "string"))) &&
    (value.runtime_names_resolved === undefined || typeof value.runtime_names_resolved === "boolean");
}

function isInstallationFile(value: unknown): value is InstallationFile {
  return isRecord(value) &&
    typeof value.source_name === "string" &&
    typeof value.destination_name === "string" &&
    typeof value.is_release === "boolean" &&
    (typeof value.release_tag === "string" || value.release_tag === null) &&
    (value.health_status === undefined || typeof value.health_status === "string");
}

function isDoctorFile(value: unknown): value is DoctorFile {
  return isRecord(value) &&
    typeof value.plugin_id === "string" &&
    typeof value.plugin_name === "string" &&
    typeof value.file === "string" &&
    typeof value.status === "string";
}

function safeText(value: string, maxLength = 256): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, maxLength);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function main(): void {
  if (typeof ui === "undefined") {
    console.log(`${PLUGIN_NAME}: in-game UI is unavailable in this OpenRCT2 session.`);
    return;
  }
  new CompanionApp().start();
}

registerPlugin({
  name: PLUGIN_NAME,
  version: PLUGIN_VERSION,
  authors: ["marvin1099"],
  type: "local",
  licence: "AGPL-3.0-only",
  minApiVersion: 114,
  targetApiVersion: 114,
  main,
});
