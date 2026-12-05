const root = document.documentElement;
const parameters = new URLSearchParams(location.search);
const directions = ["workspace", "archive", "ledger"];
const themes = ["light", "dark", "system"];
const scenes = ["directory", "file", "form"];
root.dataset.direction = directions.includes(parameters.get("direction")) ? parameters.get("direction") : "workspace";
root.dataset.theme = themes.includes(parameters.get("theme")) ? parameters.get("theme") : "light";
const status = document.getElementById("preview-status");

for (const [index, slot] of Array.from(document.querySelectorAll("[data-import-slot]")).entries()) {
  slot.append(document.getElementById("import-template").content.cloneNode(true));
  const picker = slot.querySelector("[data-tool-picker]");
  picker.id = `preview-tool-${index}`;
  picker.closest("label").htmlFor = picker.id;
  picker.addEventListener("change", () => {
    for (const code of slot.querySelectorAll("[data-code]")) code.hidden = code.dataset.code !== picker.value;
    slot.querySelector("[data-code-label]").textContent = { maven: "pom.xml", groovy: "build.gradle", kotlin: "build.gradle.kts" }[picker.value];
  });
}

function showScene(scene, moveFocus = false) {
  const active = scenes.includes(scene) ? scene : "directory";
  for (const panel of document.querySelectorAll("[data-scene-panel]")) {
    panel.hidden = panel.dataset.scenePanel !== active;
  }
  for (const link of document.querySelectorAll("[data-scene]")) {
    if (link.dataset.scene === active) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  root.dataset.scene = active;
  status.textContent = "";
  document.title = `${active === "form" ? "Repositories" : active === "file" ? "storefront-api-1.3.0.jar" : "storefront-api 1.3.0"} · Design preview`;
  if (moveFocus) document.getElementById("preview-main").focus({ preventScroll: true });
  if (window.parent !== window) window.parent.postMessage({ type: "maven-design:scene", scene: active }, "*");
}

showScene(location.hash.slice(1) || parameters.get("scene"));
window.addEventListener("hashchange", () => showScene(location.hash.slice(1), true));
document.addEventListener("click", (event) => {
  const button = event.target.closest("[data-preview-action]");
  if (button) status.textContent = `${button.dataset.previewAction}: visual preview only; no action is sent to the repository.`;
});
document.getElementById("repository-preview-form").addEventListener("submit", (event) => {
  event.preventDefault();
  status.textContent = "Visual preview only. No repository was created.";
});
