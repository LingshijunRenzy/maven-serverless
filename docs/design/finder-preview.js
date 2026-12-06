const root = document.documentElement;
const query = new URLSearchParams(location.search);
const allowedVariants = ["finder", "material", "compact"];
const allowedThemes = ["light", "dark", "system"];
const allowedScenes = ["directory", "file", "repositories"];
root.dataset.variant = allowedVariants.includes(query.get("variant")) ? query.get("variant") : "material";
root.dataset.theme = allowedThemes.includes(query.get("theme")) ? query.get("theme") : "light";

const fixtureTime = "4 Dec 2026, 22:59";
const sampleSha256 = "3b8a25775a69158b5ad2b1d17a80a88dc7b40a352a73eb27d06c612a7ce68e98";
const sampleSha1 = "3f0fe8e285b84231d701d92f2d20976ba79944d5";
const repositoryData = {
  public: { name: "Local Public", slug: "local-public", visibility: "public", policy: "release", status: "active", group: "com.example", artifact: "storefront-api", version: "1.3.0" },
  private: { name: "Local Private", slug: "local-private", visibility: "private", policy: "mixed", status: "active", group: "com.acme", artifact: "billing-service", version: "2.1.0" },
  disabled: { name: "Local Disabled", slug: "local-disabled", visibility: "private", policy: "snapshot", status: "disabled", group: "", artifact: "", version: "" },
};

function filesFor(repository) {
  const prefix = `${repository.artifact}-${repository.version}`;
  const files = [
    { name: `${prefix}.jar`, kind: "Java archive", size: "48 KiB", icon: "archive", dependency: true },
    { name: `${prefix}.pom`, kind: "Maven POM", size: "356 B", icon: "file", dependency: true },
    { name: `${prefix}-sources.jar`, kind: "Source archive", size: "48 KiB", icon: "archive", dependency: false },
  ];
  if (repository.visibility === "public") {
    files.push(
      { name: `${prefix}-javadoc.jar`, kind: "Javadoc archive", size: "48 KiB", icon: "archive", dependency: false },
      { name: `${prefix}.module`, kind: "Gradle metadata", size: "2.4 KiB", icon: "code", dependency: false },
      { name: `${prefix}.jar.asc`, kind: "PGP signature", size: "833 B", icon: "file", dependency: false },
      { name: `${prefix}.pom.asc`, kind: "PGP signature", size: "833 B", icon: "file", dependency: false },
      { name: `${prefix}-tests.jar`, kind: "Test archive", size: "12 KiB", icon: "archive", dependency: false },
    );
  }
  return files;
}

const windowElement = document.querySelector(".finder-window");
const sidebar = document.getElementById("finder-sidebar");
const inspector = document.getElementById("finder-inspector");
const sidebarToggle = document.getElementById("sidebar-toggle");
const inspectorToggle = document.getElementById("inspector-toggle");
const mediumScreen = matchMedia("(min-width: 1200px)");
const smallScreen = matchMedia("(max-width: 680px)");
let inspectorPreference = null;
let sidebarShown = true;
let repositoryKey = "public";
let settingsRepositoryKey = "public";
let scene = allowedScenes.includes(query.get("scene")) ? query.get("scene") : "directory";
let level = "version";
let selectedFile = filesFor(repositoryData.public)[0];
let buildTool = "maven";
let inspectorView = "use";
let lastAnnouncement = "";

function announce(message, visible = true) {
  if (message === lastAnnouncement) message += "\u00a0";
  lastAnnouncement = message;
  document.getElementById("workspace-announcement").textContent = visible && !inspector.hidden ? "" : message;
  if (visible) {
    document.getElementById("inspector-status").textContent = message;
    if (inspector.hidden) document.getElementById("item-status").textContent = message;
  }
}

function updatePanels() {
  const inspectorShown = inspectorPreference ?? mediumScreen.matches;
  inspector.hidden = !inspectorShown;
  sidebar.hidden = !sidebarShown || smallScreen.matches;
  windowElement.dataset.sidebar = sidebarShown && !smallScreen.matches ? "shown" : "hidden";
  windowElement.dataset.inspector = inspectorShown ? "shown" : "hidden";
  sidebarToggle.setAttribute("aria-expanded", String(sidebarShown));
  sidebarToggle.setAttribute("aria-label", sidebarShown ? "Hide sidebar" : "Show sidebar");
  inspectorToggle.setAttribute("aria-expanded", String(inspectorShown));
  inspectorToggle.setAttribute("aria-label", inspectorShown ? "Hide inspector" : "Show inspector");
}

sidebarToggle.addEventListener("click", () => {
  sidebarShown = !sidebarShown;
  updatePanels();
});
inspectorToggle.addEventListener("click", () => {
  inspectorPreference = inspector.hidden;
  updatePanels();
  if (!inspector.hidden && smallScreen.matches) inspector.scrollIntoView({ block: "start", behavior: "auto" });
});
mediumScreen.addEventListener("change", updatePanels);
smallScreen.addEventListener("change", updatePanels);

function fillFacts(target, facts) {
  target.replaceChildren();
  for (const [label, value, mono = false] of facts) {
    const row = document.createElement("div");
    const term = document.createElement("dt");
    const definition = document.createElement("dd");
    term.textContent = label;
    definition.textContent = value;
    if (mono) definition.className = "mono";
    row.append(term, definition);
    target.append(row);
  }
}

function repositoryPrefix(repository) {
  return `${repository.group.replaceAll(".", "/")}/${repository.artifact}`;
}

function currentPath() {
  const repository = repositoryData[repositoryKey];
  return `${repositoryPrefix(repository)}${level === "version" ? `/${repository.version}` : ""}`;
}

function selectedPath() {
  return `${repositoryPrefix(repositoryData[repositoryKey])}/${repositoryData[repositoryKey].version}/${selectedFile.name}`;
}

function snippets(repository) {
  const coordinate = `${repository.group}:${repository.artifact}:${repository.version}`;
  const url = `https://repo.example.org/maven/${repository.slug}`;
  if (buildTool === "maven") {
    return {
      filename: "pom.xml",
      dependency: `<dependency>\n  <groupId>${repository.group}</groupId>\n  <artifactId>${repository.artifact}</artifactId>\n  <version>${repository.version}</version>\n</dependency>`,
      repository: `<repositories>\n  <repository>\n    <id>${repository.slug}</id>\n    <url>${url}</url>\n  </repository>\n</repositories>`,
    };
  }
  const groovy = buildTool === "groovy";
  const credentials = repository.visibility === "private"
    ? groovy
      ? `\n    credentials {\n      username = providers.environmentVariable('MAVEN_REPO_TOKEN_ID').get()\n      password = providers.environmentVariable('MAVEN_REPO_SECRET').get()\n    }\n    authentication { basic(BasicAuthentication) }`
      : `\n    credentials {\n      username = providers.environmentVariable("MAVEN_REPO_TOKEN_ID").get()\n      password = providers.environmentVariable("MAVEN_REPO_SECRET").get()\n    }\n    authentication { create<BasicAuthentication>("basic") }`
    : "";
  return {
    filename: groovy ? "build.gradle" : "build.gradle.kts",
    dependency: groovy ? `dependencies {\n  implementation '${coordinate}'\n}` : `dependencies {\n  implementation("${coordinate}")\n}`,
    repository: `${repository.visibility === "private" ? "import org.gradle.authentication.http.BasicAuthentication\n\n" : ""}repositories {\n  maven {\n    ${groovy ? `url '${url}'` : `url = uri("${url}")`}${credentials}\n  }\n}`,
  };
}

function updateInspectorView() {
  document.getElementById("use-inspector").hidden = inspectorView !== "use";
  document.getElementById("details-inspector").hidden = inspectorView !== "details";
  for (const input of document.querySelectorAll('input[name="inspector-view"]')) input.checked = input.value === inspectorView;
}

function renderInspector() {
  const repository = repositoryData[repositoryKey];
  document.getElementById("artifact-inspector").hidden = scene === "repositories";
  document.getElementById("repository-inspector").hidden = scene !== "repositories";
  if (scene === "repositories") {
    const selectedRepository = repositoryData[settingsRepositoryKey];
    document.getElementById("settings-name").textContent = selectedRepository.name;
    document.getElementById("settings-slug").textContent = selectedRepository.slug;
    document.getElementById("settings-display-name").value = selectedRepository.name;
    document.getElementById("settings-visibility").value = selectedRepository.visibility;
    document.getElementById("settings-policy").value = selectedRepository.policy;
    document.getElementById("settings-status").value = selectedRepository.status;
    document.getElementById("settings-redeploy").checked = selectedRepository.status === "disabled";
    return;
  }
  const isFolder = level === "artifact";
  const hasDependency = !isFolder && selectedFile.dependency;
  document.getElementById("selection-name").textContent = isFolder ? repository.artifact : selectedFile.name;
  document.getElementById("selection-kind").textContent = isFolder ? "Artifact versions" : `${selectedFile.kind} · ${selectedFile.size}`;
  document.getElementById("selection-icon").setAttribute("href", `#i-${isFolder ? "folder" : selectedFile.icon}`);
  const useRadio = document.querySelector('input[name="inspector-view"][value="use"]');
  useRadio.disabled = !hasDependency;
  useRadio.closest("label").classList.toggle("unavailable", !hasDependency);
  if (!hasDependency) inspectorView = "details";
  updateInspectorView();
  const code = snippets(repository);
  document.getElementById("dependency-code").textContent = code.dependency;
  document.getElementById("repository-code").textContent = code.repository;
  document.getElementById("dependency-filename").textContent = code.filename;
  document.getElementById("repository-filename").textContent = code.filename;
  document.getElementById("credentials-snippet").hidden = repository.visibility !== "private" || buildTool !== "maven";
  document.getElementById("credentials-code").textContent = `<settings>\n  <servers>\n    <server>\n      <id>${repository.slug}</id>\n      <username>\${env.MAVEN_REPO_TOKEN_ID}</username>\n      <password>\${env.MAVEN_REPO_SECRET}</password>\n    </server>\n  </servers>\n</settings>`;
  const note = repository.visibility === "private"
    ? buildTool === "maven" ? "Private repository. Add a matching server entry with your token in settings.xml." : "Private repository. Set MAVEN_REPO_TOKEN_ID and MAVEN_REPO_SECRET."
    : "Public repository. No credentials required.";
  document.getElementById("credential-note").textContent = note;
  const facts = isFolder
    ? [["Repository", repository.name], ["Group", repository.group], ["Artifact", repository.artifact], ["Versions", repositoryKey === "public" ? "1.2.0, 1.3.0" : "2.1.0"]]
    : [["Repository", repository.name], ["Kind", selectedFile.kind], ["Size", selectedFile.size], ["Modified", fixtureTime], ["Path", selectedPath(), true]];
  fillFacts(document.getElementById("selection-information"), facts);
  document.getElementById("open-file-button").textContent = isFolder ? "Open version" : "Open file details";
  if (!hasDependency && !isFolder) announce("Choose the main JAR or POM for dependency configuration.");
}

function selectFile(file) {
  selectedFile = file;
  document.getElementById("inspector-status").textContent = "";
  for (const row of document.querySelectorAll("#file-rows tr")) {
    const selected = row.dataset.fileName === file.name;
    row.dataset.selected = String(selected);
    row.querySelector("button").setAttribute("aria-pressed", String(selected));
  }
  renderInspector();
  document.getElementById("item-status").textContent = `${filesFor(repositoryData[repositoryKey]).length} items · 1 selected`;
  announce(`${file.name} selected.`, false);
}

function renderFiles() {
  const container = document.getElementById("file-rows");
  container.replaceChildren();
  const repository = repositoryData[repositoryKey];
  const entries = level === "artifact"
    ? (repositoryKey === "public" ? ["1.2.0", repository.version] : [repository.version]).map((name) => ({ name, kind: "Folder", size: "—", icon: "folder", dependency: false }))
    : filesFor(repository);
  for (const file of entries) {
    const row = document.getElementById("file-row-template").content.cloneNode(true).firstElementChild;
    row.dataset.fileName = file.name;
    row.dataset.selected = String(level === "version" && file.name === selectedFile.name);
    row.querySelector(".file-name").textContent = file.name;
    row.querySelector(".entry-icon use").setAttribute("href", `#i-${file.icon}`);
    row.querySelector(".modified-cell").textContent = fixtureTime;
    row.querySelector(".kind-cell").textContent = file.kind;
    row.querySelector(".size-cell").textContent = file.size;
    const button = row.querySelector("button");
    button.setAttribute("aria-pressed", String(row.dataset.selected === "true"));
    button.addEventListener("click", () => {
      if (level === "artifact") {
        // The prototype has one populated version per repository.
        if (file.name !== repository.version) { announce("This visual sample contains the current version only."); return; }
        level = "version";
        selectedFile = filesFor(repository)[0];
        inspectorView = "use";
        render();
      } else selectFile(file);
    });
    row.addEventListener("click", (event) => {
      if (!event.target.closest("button") && level === "version") selectFile(file);
    });
    button.addEventListener("dblclick", () => {
      if (level === "version") changeScene("file");
    });
    container.append(row);
  }
  document.getElementById("item-status").textContent = `${entries.length} items${level === "version" ? " · 1 selected" : ""}`;
}

function renderRepositories() {
  const container = document.getElementById("repository-rows");
  container.replaceChildren();
  for (const [key, repository] of Object.entries(repositoryData)) {
    const row = document.getElementById("repository-row-template").content.cloneNode(true).firstElementChild;
    row.dataset.selected = String(key === settingsRepositoryKey);
    row.querySelector(".file-name").textContent = repository.name;
    row.querySelector(".visibility-cell").textContent = repository.visibility === "public" ? "Public" : "Private";
    row.querySelector(".policy-cell").textContent = repository.policy;
    row.querySelector(".status-cell").textContent = repository.status;
    const button = row.querySelector("button");
    button.setAttribute("aria-pressed", String(key === settingsRepositoryKey));
    button.addEventListener("click", () => {
      settingsRepositoryKey = key;
      document.getElementById("inspector-status").textContent = "";
      renderRepositories();
      renderInspector();
    });
    container.append(row);
  }
}

function renderFileInformation() {
  const repository = repositoryData[repositoryKey];
  document.getElementById("file-information-name").textContent = selectedFile.name;
  document.getElementById("file-information-coordinate").textContent = selectedFile.dependency ? `${repository.group}:${repository.artifact}:${repository.version}` : selectedFile.kind;
  document.querySelector(".file-large-icon use").setAttribute("href", `#i-${selectedFile.icon}`);
  const facts = [["Repository", repository.name], ["Kind", selectedFile.kind], ["Size", selectedFile.size], ["Modified", fixtureTime], ["Path", selectedPath(), true]];
  if (repositoryKey === "public" && selectedFile.name === "storefront-api-1.3.0.jar") facts.push(["SHA-256", sampleSha256, true], ["SHA-1", sampleSha1, true]);
  fillFacts(document.getElementById("file-information"), facts);
}

function renderPath() {
  const repository = repositoryData[repositoryKey];
  const container = document.getElementById("path-items");
  container.replaceChildren();
  if (scene === "repositories") {
    const item = document.createElement("li");
    item.textContent = "Repositories";
    item.setAttribute("aria-current", "page");
    container.append(item);
    return;
  }
  const parts = [repository.slug, repository.group, repository.artifact, ...(level === "version" ? [repository.version] : [])];
  for (const [index, name] of parts.entries()) {
    const item = document.createElement("li");
    const button = document.createElement(index < 2 ? "span" : "button");
    if (index >= 2) button.type = "button";
    button.textContent = name;
    if (index === parts.length - 1 && scene === "directory") button.setAttribute("aria-current", "page");
    if (index >= 2) button.addEventListener("click", () => {
      level = index < 3 ? "artifact" : "version";
      changeScene("directory");
    });
    item.append(button);
    container.append(item);
  }
  if (scene === "file") {
    const item = document.createElement("li");
    item.textContent = selectedFile.name;
    item.setAttribute("aria-current", "page");
    container.append(item);
  }
}

function render() {
  const repository = repositoryData[repositoryKey];
  document.getElementById("directory-scene").hidden = scene !== "directory";
  document.getElementById("file-scene").hidden = scene !== "file";
  document.getElementById("repositories-scene").hidden = scene !== "repositories";
  document.getElementById("window-title").textContent = scene === "repositories" ? "Repositories" : scene === "file" ? selectedFile.name : level === "artifact" ? repository.artifact : repository.version;
  document.getElementById("window-parent").textContent = scene === "repositories" ? "Administration" : repository.artifact;
  document.getElementById("title-icon").setAttribute("href", `#i-${scene === "file" ? selectedFile.icon : "folder"}`);
  document.getElementById("upload-button").hidden = scene === "repositories";
  document.getElementById("create-button").hidden = scene !== "repositories";
  document.getElementById("parent-button").disabled = scene === "repositories" || level === "artifact";
  document.getElementById("directory-coordinate").textContent = `${repository.group}:${repository.artifact}${level === "version" ? `:${repository.version}` : ""}`;
  document.getElementById("directory-visibility").textContent = repository.visibility === "public" ? "Public" : "Private";
  document.getElementById("repository-status").textContent = scene === "repositories" ? "Administrator" : `${repository.visibility === "public" ? "Public" : "Private"} · ${repository.policy === "release" ? "Releases" : "Mixed"}`;
  document.getElementById("mobile-location-select").value = scene === "repositories" ? "repositories" : repositoryKey;
  document.getElementById("manage-button").setAttribute("aria-pressed", String(scene === "repositories"));
  for (const button of document.querySelectorAll("[data-repository]")) button.setAttribute("aria-pressed", String(button.dataset.repository === repositoryKey && scene !== "repositories"));
  renderFiles();
  renderRepositories();
  renderInspector();
  renderFileInformation();
  renderPath();
  if (scene === "repositories") document.getElementById("item-status").textContent = "3 repositories";
  if (scene === "file") document.getElementById("item-status").textContent = `${selectedFile.kind} · ${selectedFile.size}`;
  root.dataset.scene = scene;
  const pageTitle = scene === "repositories" ? "Repositories" : scene === "file" ? selectedFile.name : level === "artifact" ? repository.artifact : `${repository.artifact} ${repository.version}`;
  document.title = `${pageTitle} · Maven workspace preview`;
  if (parent !== window) parent.postMessage({ type: "maven-finder:scene", scene }, location.origin);
}

function changeScene(nextScene) {
  scene = nextScene;
  document.getElementById("inspector-status").textContent = "";
  render();
}

function selectRepository(key) {
  repositoryKey = key;
  selectedFile = filesFor(repositoryData[key])[0];
  inspectorView = "use";
  level = "version";
  changeScene("directory");
}

for (const button of document.querySelectorAll("[data-repository]")) button.addEventListener("click", () => selectRepository(button.dataset.repository));
document.getElementById("manage-button").addEventListener("click", () => changeScene("repositories"));
document.getElementById("mobile-location-select").addEventListener("change", (event) => event.target.value === "repositories" ? changeScene("repositories") : selectRepository(event.target.value));
document.getElementById("parent-button").addEventListener("click", () => {
  if (scene === "file") changeScene("directory");
  else { level = "artifact"; changeScene("directory"); }
});
document.getElementById("open-file-button").addEventListener("click", () => {
  if (level === "artifact") { level = "version"; inspectorView = "use"; changeScene("directory"); }
  else changeScene("file");
});
for (const input of document.querySelectorAll('input[name="inspector-view"]')) input.addEventListener("change", () => { inspectorView = input.value; updateInspectorView(); });
for (const input of document.querySelectorAll('input[name="build-tool"]')) input.addEventListener("change", () => { buildTool = input.value; renderInspector(); });

function openDialog(id) {
  const dialog = document.getElementById(id);
  dialog.querySelector("[data-dialog-status]").textContent = "";
  dialog.showModal();
}
document.getElementById("create-button").addEventListener("click", () => openDialog("create-dialog"));
document.getElementById("upload-button").addEventListener("click", () => {
  document.getElementById("upload-repository").value = repositoryData[repositoryKey].name;
  document.getElementById("upload-prefix").value = `${currentPath()}/`;
  openDialog("upload-dialog");
});
document.getElementById("delete-button").addEventListener("click", () => {
  document.getElementById("delete-path").textContent = selectedPath();
  openDialog("delete-dialog");
});
for (const button of document.querySelectorAll("[data-close-dialog]")) button.addEventListener("click", () => button.closest("dialog").close());
for (const id of ["create-form", "upload-form"]) document.getElementById(id).addEventListener("submit", (event) => {
  event.preventDefault();
  event.currentTarget.querySelector("[data-dialog-status]").textContent = "Visual preview only. No repository data was changed.";
});
document.getElementById("settings-form").addEventListener("submit", (event) => { event.preventDefault(); announce("Visual preview only. Repository settings were not changed."); });
document.getElementById("delete-dialog").addEventListener("close", (event) => {
  if (event.target.returnValue === "delete") announce("Visual preview only. No file was deleted.");
  event.target.returnValue = "";
});
document.getElementById("download-button").addEventListener("click", () => announce("Visual preview only. No artifact download was started."));
document.getElementById("signout-preview").addEventListener("click", () => announce("Visual preview only. Your repository session is unchanged."));

async function copyConfiguration(target) {
  const text = target.textContent;
  try {
    if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
    await navigator.clipboard.writeText(text);
    announce("Copied configuration.");
  } catch {
    announce("Copy is unavailable. Select the configuration text and copy it manually.");
  }
}

if ("CommandEvent" in window) {
  document.addEventListener("command", (event) => {
    if (event.command === "--copy") void copyConfiguration(event.target);
  }, true);
} else {
  document.addEventListener("click", (event) => {
    if (!(event.target instanceof Element) || event.defaultPrevented) return;
    const button = event.target.closest('button[command="--copy"]');
    if (!button) return;
    const target = document.getElementById(button.getAttribute("commandfor"));
    if (target) void copyConfiguration(target);
  });
}

updatePanels();
render();
