/* eslint-disable @typescript-eslint/no-var-requires */
"use strict";

const obsidian = require("obsidian");
const {
  Plugin,
  PluginSettingTab,
  Setting,
  Notice,
  MarkdownRenderChild,
  normalizePath,
  editorLivePreviewField,
  editorInfoField,
} = obsidian;

let fs = null;
let path = null;
let fileURLToPath = null;
let electronShell = null;

try {
  fs = require("fs");
  path = require("path");
  fileURLToPath = require("url").fileURLToPath;
} catch (_) {
  // Mobile environment without Node.js built-ins; vault-relative embeds still work.
}

try {
  electronShell = require("electron").shell;
} catch (_) {
  // Electron shell unavailable on mobile.
}

let cmState = null;
let cmView = null;
try {
  cmState = require("@codemirror/state");
  cmView = require("@codemirror/view");
} catch (_) {
  // Fallback cleanly to Reading View if CodeMirror modules are unavailable.
}

const DEFAULT_SETTINGS = {
  maxHeight: 860,
  defaultHeight: 380,
  showToolbar: "hover", // "hover" | "always" | "never"
  importFolder: "assets/agent-embeds",
  enableLivePreview: true,
};

const EMBED_LINE_RE =
  /^\s*<agent-embed\b([^>]*?)(?:\s*\/>|>\s*<\/agent-embed>)\s*$/i;
const EMBED_GLOBAL_RE =
  /<agent-embed\b([^>]*?)(?:\s*\/>|>\s*<\/agent-embed>)/gi;

function parseAttributes(attrStr) {
  const attrs = {};
  const re = /([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let m;
  while ((m = re.exec(attrStr || "")) !== null) {
    attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? "";
  }
  return attrs;
}

function safeDecodeURIComponent(str) {
  try {
    return decodeURIComponent(str);
  } catch (_) {
    return str;
  }
}

function fileUriToLocalPath(uri) {
  if (!uri || !/^file:\/\//i.test(uri)) return null;
  if (fileURLToPath) {
    try {
      return fileURLToPath(uri);
    } catch (_) {
      // Fallback below
    }
  }
  let stripped = uri.replace(/^file:\/\//i, "");
  // Handle Windows file:///C:/...
  if (/^\/[a-zA-Z]:\//.test(stripped)) {
    stripped = stripped.slice(1);
  }
  return safeDecodeURIComponent(stripped);
}

function isRemoteUrl(src) {
  return /^https?:\/\//i.test((src || "").trim());
}

function isAbsoluteFsPath(src) {
  if (!src) return false;
  return src.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(src);
}

function getVaultBasePath(app) {
  try {
    if (app && app.vault && app.vault.adapter && typeof app.vault.adapter.getBasePath === "function") {
      return app.vault.adapter.getBasePath();
    }
  } catch (_) {}
  return null;
}

/**
 * Resolve <agent-embed src="..."> to one of:
 * - { kind: "remote", url }
 * - { kind: "vault", vaultPath, fsPath }
 * - { kind: "external", fsPath }
 * - { kind: "missing", detail }
 */
async function resolveEmbedSource(app, rawSrc, sourcePath) {
  const src = (rawSrc || "").trim();
  if (!src) {
    return { kind: "missing", detail: "缺少 src 属性" };
  }

  if (isRemoteUrl(src)) {
    return { kind: "remote", url: src };
  }

  const vaultBase = getVaultBasePath(app);

  // 1. file:// URI or absolute OS path
  if (/^file:\/\//i.test(src) || isAbsoluteFsPath(src)) {
    const fsPath = /^file:\/\//i.test(src) ? fileUriToLocalPath(src) : safeDecodeURIComponent(src);
    if (!fsPath) {
      return { kind: "missing", detail: `无法解析路径: ${src}` };
    }
    if (fs && fs.existsSync(fsPath)) {
      if (vaultBase && path) {
        const rel = path.relative(vaultBase, fsPath);
        if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
          return {
            kind: "vault",
            vaultPath: normalizePath(rel.split(path.sep).join("/")),
            fsPath,
          };
        }
      }
      return { kind: "external", fsPath };
    }
    return { kind: "missing", detail: `本地文件不存在: ${fsPath}` };
  }

  // 2. Vault-relative path (relative to current note or vault root)
  const decoded = safeDecodeURIComponent(src);
  const candidates = [];

  if (sourcePath) {
    const noteDir = sourcePath.includes("/")
      ? sourcePath.slice(0, sourcePath.lastIndexOf("/"))
      : "";
    if (noteDir) {
      const joined = normalizePath(
        path ? path.posix.join(noteDir, decoded) : `${noteDir}/${decoded}`
      );
      candidates.push(joined);
    }
  }
  candidates.push(normalizePath(decoded.replace(/^\.\//, "")));

  const seen = new Set();
  for (const cand of candidates) {
    if (!cand || seen.has(cand)) continue;
    seen.add(cand);
    try {
      if (await app.vault.adapter.exists(cand)) {
        const fsPath = vaultBase && path ? path.join(vaultBase, cand) : null;
        return { kind: "vault", vaultPath: cand, fsPath };
      }
    } catch (_) {}
  }

  // 3. Obsidian linkpath lookup fallback (allows bare filenames inside vault)
  try {
    const dest = app.metadataCache.getFirstLinkpathDest(decoded, sourcePath || "");
    if (dest && dest.path) {
      const fsPath = vaultBase && path ? path.join(vaultBase, dest.path) : null;
      return { kind: "vault", vaultPath: dest.path, fsPath };
    }
  } catch (_) {}

  return { kind: "missing", detail: `库内未找到文件: ${decoded}` };
}

function collectObsidianThemeTokens() {
  const isDark =
    typeof document !== "undefined" &&
    document.body &&
    document.body.classList.contains("theme-dark");

  const readVar = (name) => {
    try {
      if (typeof document === "undefined" || !document.body) return "";
      return getComputedStyle(document.body).getPropertyValue(name).trim();
    } catch (_) {
      return "";
    }
  };

  const background = readVar("--background-primary") || (isDark ? "#1e1e1e" : "#ffffff");
  const card = readVar("--background-secondary") || (isDark ? "#262626" : "#f8fafc");
  const sidebar = readVar("--background-secondary-alt") || card;
  const border = readVar("--background-modifier-border") || (isDark ? "#383838" : "#e2e8f0");
  const foreground = readVar("--text-normal") || (isDark ? "#dcddde" : "#0f172a");
  const muted = readVar("--text-muted") || (isDark ? "#9aa0a6" : "#64748b");
  const faint = readVar("--text-faint") || (isDark ? "#666666" : "#94a3b8");
  const primary = readVar("--interactive-accent") || (isDark ? "#60a5fa" : "#2563eb");
  const primaryFg = readVar("--text-on-accent") || "#ffffff";
  const secondary = readVar("--background-primary-alt") || (isDark ? "#2a2d34" : "#f1f5f9");
  const codeFg = readVar("--code-normal") || foreground;

  return {
    isDark,
    tokens: {
      "--background": background,
      "--content": background,
      "--card": card,
      "--sidebar": sidebar,
      "--border": border,
      "--card-border": border,
      "--foreground": foreground,
      "--muted-foreground": muted,
      "--placeholder": faint,
      "--code-foreground": codeFg,
      "--primary": primary,
      "--primary-foreground": primaryFg,
      "--secondary": secondary,
      "--secondary-foreground": foreground,
      "--accent": isDark ? "rgba(96, 165, 250, 0.16)" : "rgba(37, 99, 235, 0.08)",
      "--link": readVar("--link-color") || primary,
      "--success": readVar("--color-green") || (isDark ? "#4ade80" : "#16a34a"),
      "--warning": readVar("--color-orange") || (isDark ? "#fbbf24" : "#d97706"),
      "--error": readVar("--text-error") || (isDark ? "#f87171" : "#dc2626"),
      "--chart-1": isDark ? "#60a5fa" : "#2563eb",
      "--chart-2": isDark ? "#fb923c" : "#f97316",
      "--chart-3": isDark ? "#34d399" : "#10b981",
      "--chart-4": isDark ? "#a78bfa" : "#8b5cf6",
      "--chart-5": isDark ? "#f472b6" : "#ec4899",
      "--chart-6": isDark ? "#22d3ee" : "#06b6d4",
    },
  };
}

function buildInjectedHeadSnippet(embedId, themeInfo, fixedHeight) {
  const tokenCss = Object.entries(themeInfo.tokens)
    .map(([k, v]) => `  ${k}: ${v};`)
    .join("\n");

  const safeId = JSON.stringify(embedId);
  const isFixed = Boolean(fixedHeight);

  return `
<style id="obsidian-agent-embed-theme">
:root {
${tokenCss}
}
html, body {
  margin: 0 !important;
  padding: 0 !important;
  background: transparent !important;
  color: var(--foreground);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  font-size: 14px;
  max-width: none !important;
  height: auto !important;
  min-height: 0 !important;
  ${isFixed ? "" : "overflow-y: hidden;"}
}
body {
  padding: 8px 12px !important;
}
</style>
<script id="obsidian-agent-embed-bridge">
(function() {
  var EMBED_ID = ${safeId};
  var isFixed = ${isFixed ? "true" : "false"};
  document.documentElement.classList.toggle("light", ${themeInfo.isDark ? "false" : "true"});
  document.documentElement.classList.toggle("dark", ${themeInfo.isDark ? "true" : "false"});

  function applyTheme(data) {
    if (!data || !data.tokens) return;
    var root = document.documentElement;
    Object.keys(data.tokens).forEach(function(k) {
      root.style.setProperty(k, data.tokens[k]);
    });
    root.classList.toggle("light", !data.isDark);
    root.classList.toggle("dark", !!data.isDark);
    try {
      window.dispatchEvent(new Event("themechange"));
    } catch (_) {}
  }

  window.addEventListener("message", function(ev) {
    if (!ev || !ev.data || ev.data.type !== "agent-embed-theme") return;
    applyTheme(ev.data);
  });

  if (!isFixed) {
    var lastH = 0;
    var rafPending = false;
    function reportHeight() {
      rafPending = false;
      try {
        var body = document.body;
        if (!body) return;
        var rectH = 0;
        var children = body.children;
        for (var i = 0; i < children.length; i++) {
          var ch = children[i];
          if (ch.tagName === "SCRIPT" || ch.tagName === "STYLE") continue;
          var r = ch.getBoundingClientRect();
          if (r.bottom > rectH) rectH = r.bottom;
        }
        var measured = Math.ceil(Math.max(rectH + 10, body.scrollHeight));
        if (measured > 40 && Math.abs(measured - lastH) >= 2) {
          lastH = measured;
          window.parent.postMessage({ type: "agent-embed-resize", id: EMBED_ID, height: measured }, "*");
        }
      } catch (_) {}
    }
    function scheduleReport() {
      if (rafPending) return;
      rafPending = true;
      requestAnimationFrame(reportHeight);
    }
    window.addEventListener("DOMContentLoaded", function() {
      scheduleReport();
      setTimeout(scheduleReport, 120);
      setTimeout(scheduleReport, 450);
      if (typeof ResizeObserver !== "undefined" && document.body) {
        new ResizeObserver(scheduleReport).observe(document.body);
      }
      if (typeof MutationObserver !== "undefined" && document.body) {
        new MutationObserver(scheduleReport).observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true
        });
      }
    });
    window.addEventListener("load", scheduleReport);
    window.addEventListener("resize", scheduleReport);
  }
})();
</script>
`;
}

function injectBridgeIntoHtml(rawHtml, embedId, themeInfo, fixedHeight) {
  const snippet = buildInjectedHeadSnippet(embedId, themeInfo, fixedHeight);
  if (/<head\b[^>]*>/i.test(rawHtml)) {
    return rawHtml.replace(/<head\b[^>]*>/i, (match) => `${match}\n${snippet}`);
  }
  if (/<html\b[^>]*>/i.test(rawHtml)) {
    return rawHtml.replace(/<html\b[^>]*>/i, (match) => `${match}\n<head>${snippet}</head>`);
  }
  return `<!DOCTYPE html><html><head><meta charset="UTF-8">${snippet}</head><body>${rawHtml}</body></html>`;
}

function parseHeightPx(val) {
  if (!val) return null;
  const n = parseInt(String(val).replace(/px$/i, "").trim(), 10);
  return Number.isFinite(n) && n >= 80 && n <= 4000 ? n : null;
}

/**
 * Extract real <agent-embed ...> tags from raw markdown lines,
 * ignoring fenced code blocks and inline backtick code spans.
 */
function extractRealEmbedTags(rawText) {
  const results = [];
  if (!rawText || !rawText.toLowerCase().includes("<agent-embed")) {
    return results;
  }
  const lines = rawText.split(/\r?\n/);
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
      }
      continue;
    }
    if (inFence) continue;

    // Strip inline code spans (`...` or ``...``) so docs/examples are not rendered
    const withoutInlineCode = line.replace(/(`+)[^`]*?\1/g, "");
    EMBED_GLOBAL_RE.lastIndex = 0;
    let m;
    while ((m = EMBED_GLOBAL_RE.exec(withoutInlineCode)) !== null) {
      const attrs = parseAttributes(m[1]);
      if (attrs.src) {
        results.push({ src: attrs.src, height: attrs.height || "" });
      }
    }
  }
  return results;
}

class AgentEmbedRenderChild extends MarkdownRenderChild {
  constructor(containerEl, plugin, embedId) {
    super(containerEl);
    this.plugin = plugin;
    this.embedId = embedId;
  }
  onunload() {
    this.plugin.unregisterFrame(this.embedId);
  }
}

function buildLivePreviewExtension(plugin) {
  if (!cmState || !cmView) return null;
  const { StateField, RangeSetBuilder } = cmState;
  const { EditorView, Decoration, WidgetType } = cmView;

  class AgentEmbedWidget extends WidgetType {
    constructor(src, heightAttr, sourcePath, epoch) {
      super();
      this.src = src;
      this.heightAttr = heightAttr;
      this.sourcePath = sourcePath;
      this.epoch = epoch;
      this.embedId = null;
    }

    eq(other) {
      return (
        other instanceof AgentEmbedWidget &&
        other.src === this.src &&
        other.heightAttr === this.heightAttr &&
        other.sourcePath === this.sourcePath &&
        other.epoch === this.epoch
      );
    }

    toDOM() {
      const { wrapper, embedId } = plugin.createEmbedElement(
        this.src,
        this.heightAttr,
        this.sourcePath
      );
      this.embedId = embedId;
      return wrapper;
    }

    destroy() {
      if (this.embedId) {
        plugin.unregisterFrame(this.embedId);
        this.embedId = null;
      }
    }

    ignoreEvent() {
      return true;
    }
  }

  function selectionTouchesRange(selection, from, to) {
    if (!selection || !selection.ranges) return false;
    for (const r of selection.ranges) {
      if (r.from <= to && r.to >= from) return true;
    }
    return false;
  }

  function buildDecorations(state) {
    if (!plugin.settings.enableLivePreview) return Decoration.none;
    if (editorLivePreviewField) {
      const isLivePreview = state.field(editorLivePreviewField, false);
      if (!isLivePreview) return Decoration.none;
    }

    const builder = new RangeSetBuilder();
    const doc = state.doc;
    const editorInfo = editorInfoField ? state.field(editorInfoField, false) : null;
    const activeFile =
      (editorInfo && editorInfo.file) || plugin.app.workspace.getActiveFile();
    const sourcePath = activeFile ? activeFile.path : "";

    let inFence = false;
    let fenceChar = "";
    let fenceLen = 0;

    for (let lineNo = 1; lineNo <= doc.lines; lineNo++) {
      const line = doc.line(lineNo);
      const trimmed = line.text.trim();
      const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
      if (fenceMatch) {
        const marker = fenceMatch[1];
        if (!inFence) {
          inFence = true;
          fenceChar = marker[0];
          fenceLen = marker.length;
        } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
          inFence = false;
        }
        continue;
      }
      if (inFence) continue;
      if (!line.text.toLowerCase().includes("agent-embed")) continue;
      const m = EMBED_LINE_RE.exec(line.text);
      if (!m) continue;

      if (selectionTouchesRange(state.selection, line.from, line.to)) {
        continue;
      }

      const attrs = parseAttributes(m[1]);
      if (!attrs.src) continue;

      const widget = new AgentEmbedWidget(
        attrs.src,
        attrs.height || "",
        sourcePath,
        plugin.renderEpoch
      );
      builder.add(
        line.from,
        line.to,
        Decoration.replace({ widget, block: true })
      );
    }

    return builder.finish();
  }

  return StateField.define({
    create(state) {
      return buildDecorations(state);
    },
    update(decorations, tr) {
      if (tr.docChanged || tr.selection || tr.reconfigured) {
        return buildDecorations(tr.state);
      }
      return decorations;
    },
    provide(field) {
      return EditorView.decorations.from(field);
    },
  });
}

class AgentEmbedSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "Agent Embed 设置" });

    new Setting(containerEl)
      .setName("启用实时预览（Live Preview）渲染")
      .setDesc("关闭后仅在阅读模式（Reading View）下渲染 <agent-embed>；重启或重新打开笔记生效。")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.enableLivePreview)
          .onChange(async (value) => {
            this.plugin.settings.enableLivePreview = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("最大自动高度（px）")
      .setDesc("自动撑开 iframe 的最大高度，填 0 表示不限制（默认 860）。")
      .addText((text) =>
        text
          .setPlaceholder("860")
          .setValue(String(this.plugin.settings.maxHeight))
          .onChange(async (value) => {
            const n = parseInt(value.trim(), 10);
            this.plugin.settings.maxHeight = Number.isFinite(n) && n >= 0 ? n : 860;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("悬浮工具栏显示方式")
      .setDesc("提供刷新、浏览器打开及“导入到当前库”快捷按钮。")
      .addDropdown((drop) =>
        drop
          .addOption("hover", "鼠标悬停时显示（推荐）")
          .addOption("always", "始终显示")
          .addOption("never", "隐藏")
          .setValue(this.plugin.settings.showToolbar)
          .onChange(async (value) => {
            this.plugin.settings.showToolbar = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("导入到库的默认目录")
      .setDesc("点击“导入到库”或执行批量导入命令时，外部 HTML 将复制到此 Vault 目录。")
      .addText((text) =>
        text
          .setPlaceholder("assets/agent-embeds")
          .setValue(this.plugin.settings.importFolder)
          .onChange(async (value) => {
            this.plugin.settings.importFolder =
              normalizePath(value.trim() || "assets/agent-embeds");
            await this.plugin.saveSettings();
          })
      );
  }
}

class AgentEmbedPlugin extends Plugin {
  async onload() {
    await this.loadSettings();
    this.activeFrames = new Map();
    this.frameCounter = 0;
    this.renderEpoch = 0;

    // 1. Global postMessage listener for auto-resize from sandboxed iframes
    this._onWindowMessage = (ev) => {
      if (!ev || !ev.data || ev.data.type !== "agent-embed-resize") return;
      const entry = this.activeFrames.get(ev.data.id);
      if (!entry || !entry.iframe || entry.fixedHeight) return;
      const rawH = Number(ev.data.height);
      if (!Number.isFinite(rawH) || rawH <= 0) return;
      const maxH = this.settings.maxHeight;
      const clamped = maxH > 0 ? Math.min(maxH, Math.max(120, rawH)) : Math.max(120, rawH);
      entry.iframe.style.height = `${Math.ceil(clamped)}px`;
    };
    window.addEventListener("message", this._onWindowMessage);

    // 2. Live theme sync whenever user switches Obsidian Light/Dark or CSS theme
    this.registerEvent(
      this.app.workspace.on("css-change", () => {
        this.broadcastThemeToFrames();
      })
    );

    // 3. Reading View Markdown Post Processor (supports both preserved DOM tags and DOMPurify-stripped recovery)
    this.registerMarkdownPostProcessor((el, ctx) => {
      if (el.dataset && el.dataset.agentEmbedHandled === "1") return;

      const nodes = el.querySelectorAll("agent-embed");
      if (nodes && nodes.length > 0) {
        if (el.dataset) el.dataset.agentEmbedHandled = "1";
        nodes.forEach((node) => {
          const src = node.getAttribute("src") || "";
          const heightAttr = node.getAttribute("height") || "";
          const { wrapper, embedId } = this.createEmbedElement(
            src,
            heightAttr,
            ctx.sourcePath || ""
          );

          const parent = node.parentElement;
          const isSoleP =
            parent &&
            parent.tagName === "P" &&
            Array.from(parent.childNodes).every(
              (n) => n === node || (n.nodeType === 3 && !n.textContent.trim())
            );
          if (isSoleP) {
            parent.replaceWith(wrapper);
          } else {
            node.replaceWith(wrapper);
          }

          ctx.addChild(new AgentEmbedRenderChild(wrapper, this, embedId));
        });
        return;
      }

      // Path 2: Obsidian's DOMPurify strips custom hyphenated HTML elements (<agent-embed>)
      // before post-processors run; recover exact tags from raw Markdown via ctx.getSectionInfo.
      if (el.querySelector(".agent-embed-wrapper")) return;
      const sec =
        ctx.getSectionInfo(el) ||
        (el.firstElementChild ? ctx.getSectionInfo(el.firstElementChild) : null);
      if (!sec || typeof sec.text !== "string") return;

      const slice = sec.text
        .split(/\r?\n/)
        .slice(sec.lineStart, sec.lineEnd + 1)
        .join("\n");
      const recovered = extractRealEmbedTags(slice);
      if (recovered.length === 0) return;

      if (el.dataset) el.dataset.agentEmbedHandled = "1";
      // Remove empty <p> left behind after DOMPurify stripped the standalone tag
      if (
        el.children.length === 1 &&
        el.firstElementChild.tagName === "P" &&
        !el.firstElementChild.textContent.trim()
      ) {
        el.firstElementChild.remove();
      }
      for (const item of recovered) {
        const { wrapper, embedId } = this.createEmbedElement(
          item.src,
          item.height,
          ctx.sourcePath || ""
        );
        el.appendChild(wrapper);
        ctx.addChild(new AgentEmbedRenderChild(wrapper, this, embedId));
      }
    });

    // 3b. Bonus: Fenced code block syntax (```agent-embed ...```) for callouts/transclusions
    this.registerMarkdownCodeBlockProcessor("agent-embed", (source, el, ctx) => {
      const lines = source
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      let src = "";
      let heightAttr = "";
      for (const line of lines) {
        if (/^src\s*:/i.test(line)) {
          src = line.replace(/^src\s*:/i, "").trim();
        } else if (/^height\s*:/i.test(line)) {
          heightAttr = line.replace(/^height\s*:/i, "").trim();
        } else if (!src) {
          src = line;
        }
      }
      const { wrapper, embedId } = this.createEmbedElement(
        src,
        heightAttr,
        ctx.sourcePath || ""
      );
      el.appendChild(wrapper);
      ctx.addChild(new AgentEmbedRenderChild(wrapper, this, embedId));
    });

    // 4. Live Preview CodeMirror 6 Extension
    try {
      const lpExt = buildLivePreviewExtension(this);
      if (lpExt) {
        this.registerEditorExtension(lpExt);
      }
    } catch (err) {
      console.warn("[agent-embed] Live Preview extension init skipped:", err);
    }

    // 5. Command: Batch-import all external file:// <agent-embed> in current note into vault
    this.addCommand({
      id: "import-external-agent-embeds",
      name: "将当前笔记中所有外部 <agent-embed> HTML 导入到本库",
      callback: () => this.importAllExternalInActiveNote(),
    });

    this.addSettingTab(new AgentEmbedSettingTab(this.app, this));
  }

  onunload() {
    if (this._onWindowMessage) {
      window.removeEventListener("message", this._onWindowMessage);
    }
    this.activeFrames.clear();
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
    this.renderEpoch += 1;
  }

  unregisterFrame(embedId) {
    this.activeFrames.delete(embedId);
  }

  broadcastThemeToFrames() {
    const themeInfo = collectObsidianThemeTokens();
    for (const entry of this.activeFrames.values()) {
      try {
        if (entry.iframe && entry.iframe.contentWindow) {
          entry.iframe.contentWindow.postMessage(
            {
              type: "agent-embed-theme",
              isDark: themeInfo.isDark,
              tokens: themeInfo.tokens,
            },
            "*"
          );
        }
      } catch (_) {}
    }
  }

  createEmbedElement(src, heightAttr, sourcePath) {
    const embedId = `ae-${++this.frameCounter}-${Date.now().toString(36)}`;
    const fixedHeight = parseHeightPx(heightAttr);

    const wrapper = document.createElement("div");
    wrapper.className = "agent-embed-wrapper";
    if (this.settings.showToolbar === "always") {
      wrapper.classList.add("toolbar-always");
    }

    const loadContent = async () => {
      wrapper.innerHTML = "";
      const resolved = await resolveEmbedSource(this.app, src, sourcePath);

      if (resolved.kind === "missing") {
        const errBox = document.createElement("div");
        errBox.className = "agent-embed-error";
        const title = document.createElement("div");
        title.className = "agent-embed-error-title";
        title.textContent = "无法加载 <agent-embed> 组件";
        const detail = document.createElement("div");
        detail.className = "agent-embed-error-path";
        detail.textContent = resolved.detail;
        errBox.appendChild(title);
        errBox.appendChild(detail);
        wrapper.appendChild(errBox);
        return;
      }

      if (this.settings.showToolbar !== "never") {
        const toolbar = document.createElement("div");
        toolbar.className = "agent-embed-toolbar";

        const reloadBtn = document.createElement("button");
        reloadBtn.className = "agent-embed-btn";
        reloadBtn.type = "button";
        reloadBtn.textContent = "刷新";
        reloadBtn.title = "重新从磁盘读取 HTML";
        reloadBtn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          loadContent();
        });
        toolbar.appendChild(reloadBtn);

        if (resolved.kind === "external" && fs) {
          const importBtn = document.createElement("button");
          importBtn.className = "agent-embed-btn";
          importBtn.type = "button";
          importBtn.textContent = "导入到库";
          importBtn.title = "复制 HTML 到当前 Vault 并更新引用路径（方便跨设备同步）";
          importBtn.addEventListener("click", async (e) => {
            e.preventDefault();
            e.stopPropagation();
            await this.importSingleEmbed(src, resolved.fsPath, sourcePath);
          });
          toolbar.appendChild(importBtn);
        }

        if (electronShell && (resolved.fsPath || resolved.url)) {
          const openBtn = document.createElement("button");
          openBtn.className = "agent-embed-btn";
          openBtn.type = "button";
          openBtn.textContent = "浏览器打开";
          openBtn.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (resolved.url) {
              electronShell.openExternal(resolved.url);
            } else if (resolved.fsPath) {
              electronShell.openPath(resolved.fsPath);
            }
          });
          toolbar.appendChild(openBtn);
        }

        wrapper.appendChild(toolbar);
      }

      const iframe = document.createElement("iframe");
      iframe.className = "agent-embed-iframe";
      iframe.setAttribute("sandbox", "allow-scripts allow-downloads allow-popups");
      iframe.setAttribute("loading", "lazy");
      iframe.style.height = `${fixedHeight || this.settings.defaultHeight}px`;

      if (resolved.kind === "remote") {
        iframe.src = resolved.url;
      } else {
        let rawHtml = "";
        try {
          if (resolved.kind === "vault") {
            rawHtml = await this.app.vault.adapter.read(resolved.vaultPath);
          } else if (resolved.kind === "external" && fs) {
            rawHtml = fs.readFileSync(resolved.fsPath, "utf-8");
          }
        } catch (readErr) {
          const errBox = document.createElement("div");
          errBox.className = "agent-embed-error";
          errBox.textContent = `读取 HTML 失败: ${readErr && readErr.message ? readErr.message : String(readErr)}`;
          wrapper.appendChild(errBox);
          return;
        }

        const themeInfo = collectObsidianThemeTokens();
        iframe.srcdoc = injectBridgeIntoHtml(rawHtml, embedId, themeInfo, fixedHeight);
      }

      this.activeFrames.set(embedId, { iframe, fixedHeight });
      wrapper.appendChild(iframe);
    };

    loadContent();
    return { wrapper, embedId };
  }

  async ensureVaultFolder(folderPath) {
    const clean = normalizePath(folderPath);
    if (!clean) return;
    const parts = clean.split("/");
    let cur = "";
    for (const p of parts) {
      cur = cur ? `${cur}/${p}` : p;
      try {
        if (!(await this.app.vault.adapter.exists(cur))) {
          await this.app.vault.createFolder(cur);
        }
      } catch (_) {}
    }
  }

  async copyExternalToVault(fsPath) {
    if (!fs || !path || !fs.existsSync(fsPath)) {
      throw new Error(`找不到源文件: ${fsPath}`);
    }
    const folder = normalizePath(this.settings.importFolder || "assets/agent-embeds");
    await this.ensureVaultFolder(folder);
    const baseName = path.basename(fsPath);
    const targetPath = normalizePath(`${folder}/${baseName}`);
    const content = fs.readFileSync(fsPath, "utf-8");
    await this.app.vault.adapter.write(targetPath, content);
    return targetPath;
  }

  async importSingleEmbed(rawSrc, fsPath, sourcePath) {
    try {
      const targetVaultPath = await this.copyExternalToVault(fsPath);
      const file =
        (sourcePath && this.app.vault.getAbstractFileByPath(sourcePath)) ||
        this.app.workspace.getActiveFile();
      if (file && typeof this.app.vault.process === "function") {
        await this.app.vault.process(file, (content) =>
          content.split(rawSrc).join(targetVaultPath)
        );
      }
      new Notice(`已导入到 ${targetVaultPath} 并更新引用`);
    } catch (err) {
      new Notice(`导入失败: ${err && err.message ? err.message : String(err)}`);
    }
  }

  async importAllExternalInActiveNote() {
    const file = this.app.workspace.getActiveFile();
    if (!file) {
      new Notice("请先打开一篇 Markdown 笔记");
      return;
    }
    const content = await this.app.vault.read(file);
    const items = extractRealEmbedTags(content);
    if (items.length === 0) {
      new Notice("当前笔记中没有发现 <agent-embed> 标签");
      return;
    }

    const replacements = new Map();
    let count = 0;
    for (const item of items) {
      if (!item.src || replacements.has(item.src)) continue;
      const resolved = await resolveEmbedSource(this.app, item.src, file.path);
      if (resolved.kind === "external" && resolved.fsPath) {
        const targetVaultPath = await this.copyExternalToVault(resolved.fsPath);
        replacements.set(item.src, targetVaultPath);
        count++;
      }
    }

    if (count === 0) {
      new Notice("没有需要导入的外部本地 <agent-embed> 文件");
      return;
    }

    await this.app.vault.process(file, (text) => {
      let next = text;
      for (const [oldSrc, newSrc] of replacements.entries()) {
        next = next.split(oldSrc).join(newSrc);
      }
      return next;
    });

    new Notice(`已批量导入 ${count} 个交互图表到 ${this.settings.importFolder} 并更新路径`);
  }
}

module.exports = AgentEmbedPlugin;
module.exports.default = AgentEmbedPlugin;
// Export pure helpers for unit testing
module.exports._internals = {
  EMBED_LINE_RE,
  EMBED_GLOBAL_RE,
  parseAttributes,
  fileUriToLocalPath,
  resolveEmbedSource,
  injectBridgeIntoHtml,
  parseHeightPx,
  extractRealEmbedTags,
};
