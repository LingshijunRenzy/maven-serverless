const variants = {
  finder: { name: "A1 访达列表", description: "30px 列表行、200px 侧栏、清晰的蓝色选择；主区和检查器共享一个窗口。" },
  material: { name: "A2 柔和材质", description: "默认方向：34px 列表行、更柔和的工具栏与侧栏材质；数据和代码保持不透明。" },
  compact: { name: "A3 专业紧凑", description: "28px 列表行、窄侧栏和更短的工具栏；接近访达与开发工具之间的密度。" },
};
const scenes = { directory: "文件列表", file: "文件详情", repositories: "仓库设置" };
const preview = document.getElementById("finder-preview");
const sceneSelect = document.getElementById("scene");
const themeSelect = document.getElementById("theme");
const viewportSelect = document.getElementById("viewport");
const query = new URLSearchParams(location.search);
const initialVariant = Object.hasOwn(variants, query.get("variant")) ? query.get("variant") : "material";
document.querySelector(`input[name="variant"][value="${initialVariant}"]`).checked = true;
if (!query.has("variant")) {
  const parameters = new URLSearchParams({ variant: initialVariant, scene: "directory", theme: "light", viewport: "desktop" });
  history.replaceState(null, "", `?${parameters}`);
}
for (const control of [sceneSelect, themeSelect, viewportSelect]) {
  const value = query.get(control.name);
  if ([...control.options].some((option) => option.value === value)) control.value = value;
}

function state() {
  return { variant: document.querySelector('input[name="variant"]:checked').value, scene: sceneSelect.value, theme: themeSelect.value };
}

function updateMetadata() {
  const current = state();
  preview.title = `${variants[current.variant].name}，${scenes[current.scene]}视觉草稿`;
  document.getElementById("variant-description").textContent = variants[current.variant].description;
  document.querySelector(".finder-stage").dataset.viewport = viewportSelect.value;
  const parameters = new URLSearchParams({ ...current, viewport: viewportSelect.value });
  history.replaceState(null, "", `?${parameters}`);
  document.getElementById("study-status").textContent = preview.title;
}

function updatePreview() {
  preview.src = `finder-preview.html?${new URLSearchParams(state())}`;
  updateMetadata();
}

for (const control of document.querySelectorAll('input[name="variant"], .study-select select')) {
  control.addEventListener("change", control === viewportSelect ? updateMetadata : updatePreview);
}
window.addEventListener("message", (event) => {
  if (event.source !== preview.contentWindow || event.origin !== location.origin) return;
  if (event.data?.type === "maven-finder:scene" && Object.hasOwn(scenes, event.data.scene)) {
    sceneSelect.value = event.data.scene;
    updateMetadata();
  }
});
updatePreview();
