const { Plugin, Notice, TFolder, normalizePath } = require("obsidian");

const AUTO_SYNC_DELAY_MS = 900;
const STARTUP_SYNC_DELAY_MS = 1400;

module.exports = class AnuPpuccinGraphSync extends Plugin {
  async onload() {
    this.state = (await this.loadData()) || { syncedQueries: [] };
    this.syncTimer = null;
    this.isSyncing = false;

    this.addRibbonIcon("palette", "Sync AnuPpuccin folder colors to Graph", () => {
      this.syncToGraph({ showNotice: true });
    });

    this.addCommand({
      id: "sync-folder-colors-to-graph",
      name: "Sync AnuPpuccin folder colors to Graph View",
      callback: () => this.syncToGraph({ showNotice: true }),
    });

    this.addCommand({
      id: "remove-synced-folder-color-groups",
      name: "Remove synced folder color groups from Graph View",
      callback: () => this.removeSyncedGroups(true),
    });

    // Re-sync when folders are created, removed, or renamed.
    this.registerEvent(this.app.vault.on("create", () => this.scheduleSync()));
    this.registerEvent(this.app.vault.on("delete", () => this.scheduleSync()));
    this.registerEvent(this.app.vault.on("rename", () => this.scheduleSync()));

    // Style Settings changes AnuPpuccin mostly through classes/CSS variables on <body>.
    // Watching only body attributes keeps this lightweight and catches palette changes.
    this.bodyObserver = new MutationObserver((mutations) => {
      if (mutations.some((m) => m.type === "attributes" && (m.attributeName === "class" || m.attributeName === "style"))) {
        this.scheduleSync();
      }
    });

    this.bodyObserver.observe(document.body, {
      attributes: true,
      attributeFilter: ["class", "style"],
    });
    this.register(() => this.bodyObserver.disconnect());

    this.app.workspace.onLayoutReady(() => {
      window.setTimeout(() => this.syncToGraph({ showNotice: false }), STARTUP_SYNC_DELAY_MS);
    });
  }

  onunload() {
    if (this.syncTimer) window.clearTimeout(this.syncTimer);
  }

  scheduleSync() {
    if (this.syncTimer) window.clearTimeout(this.syncTimer);
    this.syncTimer = window.setTimeout(() => {
      this.syncTimer = null;
      this.syncToGraph({ showNotice: false });
    }, AUTO_SYNC_DELAY_MS);
  }

  getRainbowMode() {
    const body = document.body;
    if (body.classList.contains("anp-full-rainbow-color-toggle")) return "full";
    if (body.classList.contains("anp-simple-rainbow-color-toggle")) return "simple";
    return "none";
  }

  async syncToGraph({ showNotice = false } = {}) {
    if (this.isSyncing) return;
    this.isSyncing = true;

    try {
      const mode = this.getRainbowMode();
      if (mode === "none") {
        if (showNotice) {
          new Notice("AnuPpuccin Graph Sync: ative Rainbow Folders (Full ou Simple) no Style Settings primeiro.");
        }
        return;
      }

      const inheritSubfolders = document.body.classList.contains("anp-rainbow-subfolder-color-toggle");
      const mappings = this.buildFolderColorMappings(mode, inheritSubfolders);

      if (!mappings.length) {
        if (showNotice) new Notice("AnuPpuccin Graph Sync: nenhuma pasta colorida foi encontrada.");
        return;
      }

      // More-specific paths must come first, otherwise a parent path group can win first.
      mappings.sort((a, b) => {
        const depthDiff = b.path.split("/").length - a.path.split("/").length;
        return depthDiff || a.path.localeCompare(b.path);
      });

      const newGroups = mappings.map(({ path, rgb }) => ({
        query: `path:\"${this.escapeGraphQuery(path)}\"`,
        color: {
          a: 1,
          rgb: this.rgbToInteger(rgb),
        },
      }));

      const graphPath = normalizePath(`${this.app.vault.configDir}/graph.json`);
      const adapter = this.app.vault.adapter;
      let graphConfig = {};

      try {
        if (await adapter.exists(graphPath)) {
          const raw = await adapter.read(graphPath);
          graphConfig = raw.trim() ? JSON.parse(raw) : {};
        }
      } catch (error) {
        console.warn("AnuPpuccin Graph Sync: could not read graph.json; creating a fresh config object.", error);
        graphConfig = {};
      }

      const oldGroups = Array.isArray(graphConfig.colorGroups) ? graphConfig.colorGroups : [];
      const previousQueries = new Set(
        graphConfig["anp-graph-sync-managed-queries"] || this.state.syncedQueries || []
      );

      // Preserve groups the user created manually. User groups stay first because
      // Obsidian gives earlier color groups higher priority.
      const preservedGroups = oldGroups.filter((group) => !previousQueries.has(group?.query));
      graphConfig.colorGroups = [...preservedGroups, ...newGroups];
      graphConfig["anp-graph-sync-managed-queries"] = newGroups.map((group) => group.query);

      // Create one safety backup before this plugin ever modifies graph.json.
      const backupPath = normalizePath(`${this.app.vault.configDir}/graph.anuppuccin-graph-sync-backup.json`);
      if (!(await adapter.exists(backupPath)) && (await adapter.exists(graphPath))) {
        try {
          const originalRaw = await adapter.read(graphPath);
          await adapter.write(backupPath, originalRaw);
        } catch (backupError) {
          console.warn("AnuPpuccin Graph Sync: could not create graph.json backup.", backupError);
        }
      }

      await adapter.write(graphPath, JSON.stringify(graphConfig, null, 2));
   

      this.state.syncedQueries = newGroups.map((group) => group.query);
      await this.saveData(this.state);

      if (showNotice) {
        new Notice(
          `AnuPpuccin Graph Sync: ${newGroups.length} grupo(s) sincronizado(s). Se o Graph View já estiver aberto, feche e abra novamente para atualizar.`
        );
      }
    } catch (error) {
      console.error("AnuPpuccin Graph Sync: sync failed", error);
      if (showNotice) new Notice(`AnuPpuccin Graph Sync: erro ao sincronizar. Veja o console (Ctrl+Shift+I).`);
    } finally {
      this.isSyncing = false;
    }
  }

  buildFolderColorMappings(mode, inheritSubfolders) {
    const root = this.app.vault.getRoot();
    const mappings = [];

    // Full Rainbow colors only the first level. Simple + inheritance also only
    // needs first-level graph groups because path:"Parent" includes descendants.
    if (mode === "full" || inheritSubfolders) {
      return this.mapFolderChildren(root.children || [], "root");
    }

    // Simple Rainbow without inheritance: each folder can have its own rainbow
    // position within its parent, so recurse and create specific path groups.
    const walk = (folder) => {
      const children = folder.children || [];
      mappings.push(...this.mapFolderChildren(children, "nested"));
      for (const child of children) {
        if (child instanceof TFolder) walk(child);
      }
    };

    walk(root);
    return mappings;
  }

  mapFolderChildren(children, level) {
    if (!children?.length) return [];

    // Recreate the small piece of the File Explorer DOM that AnuPpuccin targets
    // with nth-child selectors. This asks the browser/CSS engine for the SAME
    // --rainbow-folder-color that the active theme/snippet would use.
    const outer = document.createElement("div");
    outer.className = level === "root" ? "nav-files-container" : "anp-graph-sync-probe";
    outer.setAttribute("aria-hidden", "true");
    outer.style.cssText = "position:fixed;left:-100000px;top:-100000px;visibility:hidden;pointer-events:none;width:1px;height:1px;overflow:hidden;";

    const inner = document.createElement("div");
    if (level === "nested") inner.className = "nav-folder-children";
    outer.appendChild(inner);

    // AnuPpuccin's current selectors start at nth-child(... + 2), matching the
    // File Explorer's leading virtual/structural child. Keep one dummy element.
    const spacer = document.createElement("div");
    spacer.className = "anuppuccin-graph-sync-spacer";
    inner.appendChild(spacer);

    const folderElements = [];
    for (const child of children) {
      const el = document.createElement("div");
      if (child instanceof TFolder) {
        el.className = "nav-folder";
        folderElements.push({ folder: child, el });
      } else {
        el.className = "nav-file";
      }
      inner.appendChild(el);
    }

    document.body.appendChild(outer);

    const mappings = [];
    try {
      for (const { folder, el } of folderElements) {
        const rgb = this.readRainbowRgb(el);
        if (rgb) mappings.push({ path: folder.path, rgb });
      }
    } finally {
      outer.remove();
    }

    return mappings;
  }

  readRainbowRgb(el) {
    // Reading a normal computed color forces nested CSS variables such as
    // --rainbow-folder-color: var(--ctp-red) to resolve to concrete RGB values.
    const probe = document.createElement("span");
    probe.style.color = "rgb(var(--rainbow-folder-color))";
    el.appendChild(probe);

    const computed = getComputedStyle(probe).color;
    probe.remove();

    return this.parseCssRgb(computed);
  }

  parseCssRgb(value) {
    if (!value) return null;

    // Chromium usually returns rgb(123, 45, 67) or rgba(...).
    const match = value.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i);
    if (!match) return null;

    const clamp = (n) => Math.max(0, Math.min(255, Math.round(Number(n))));
    return {
      r: clamp(match[1]),
      g: clamp(match[2]),
      b: clamp(match[3]),
    };
  }

  rgbToInteger({ r, g, b }) {
    return ((r & 255) << 16) | ((g & 255) << 8) | (b & 255);
  }

  escapeGraphQuery(path) {
    return String(path).replace(/\\/g, "\\\\").replace(/\"/g, '\\"');
  }

  async removeSyncedGroups(showNotice = false) {
    try {
      const graphPath = normalizePath(`${this.app.vault.configDir}/graph.json`);
      const adapter = this.app.vault.adapter;
      if (!(await adapter.exists(graphPath))) {
        if (showNotice) new Notice("AnuPpuccin Graph Sync: graph.json ainda não existe.");
        return;
      }

      const raw = await adapter.read(graphPath);
      const graphConfig = raw.trim() ? JSON.parse(raw) : {};
      const previousQueries = new Set(
        graphConfig["anp-graph-sync-managed-queries"] || this.state.syncedQueries || []
      );
      const oldGroups = Array.isArray(graphConfig.colorGroups) ? graphConfig.colorGroups : [];

      graphConfig.colorGroups = oldGroups.filter((group) => !previousQueries.has(group?.query));
      delete graphConfig["anp-graph-sync-managed-queries"];
      await adapter.write(graphPath, JSON.stringify(graphConfig, null, 2));

      this.state.syncedQueries = [];
      await this.saveData(this.state);

      if (showNotice) {
        new Notice("AnuPpuccin Graph Sync: grupos sincronizados removidos. Reabra o Graph View para atualizar.");
      }
    } catch (error) {
      console.error("AnuPpuccin Graph Sync: failed removing groups", error);
      if (showNotice) new Notice("AnuPpuccin Graph Sync: erro ao remover os grupos.");
    }
  }
};
