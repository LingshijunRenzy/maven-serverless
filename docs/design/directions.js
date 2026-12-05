const descriptions = {
  workspace: "品牌栏收紧，仓库上下文留在侧边，文件与导入代码成为工作区的中心。",
  archive: "组织名保留清楚的存在感，目录像连续的档案索引，导入说明跟在正文之后。",
  ledger: "路径、文件与操作采用紧密的记录面板排列；可以切到深色观察琥珀色动作与石墨色表面。",
};
const names = { workspace: "A 代码工作区", archive: "B 软件档案目录", ledger: "C 发布记录面板" };
const sceneNames = { directory: "版本目录", file: "文件详情", form: "仓库管理与表单" };
const preview = document.getElementById("preview");
const scene = document.getElementById("scene");
const theme = document.getElementById("theme");
const viewport = document.getElementById("viewport");
const parameters = new URLSearchParams(location.search);
const initialDirection = parameters.get("direction");
if (Object.hasOwn(names, initialDirection)) {
  document.querySelector(`input[name="direction"][value="${initialDirection}"]`).checked = true;
}
for (const control of [scene, theme, viewport]) {
  const value = parameters.get(control.name);
  if (Array.from(control.options).some((option) => option.value === value)) control.value = value;
}

function updateBoardMetadata() {
  const direction = document.querySelector('input[name="direction"]:checked').value;
  const query = new URLSearchParams({ direction, scene: scene.value, theme: theme.value });
  preview.title = `${names[direction]}，${sceneNames[scene.value]}视觉草稿`;
  document.querySelector(".preview-stage").dataset.viewport = viewport.value;
  document.getElementById("direction-description").textContent = descriptions[direction];
  query.set("viewport", viewport.value);
  history.replaceState(null, "", `?${query}`);
  document.getElementById("preview-description").textContent = `${names[direction]} · ${sceneNames[scene.value]}`;
}

function updatePreview() {
  const direction = document.querySelector('input[name="direction"]:checked').value;
  const query = new URLSearchParams({ direction, scene: scene.value, theme: theme.value });
  preview.src = `preview.html?${query}`;
  updateBoardMetadata();
}

for (const control of document.querySelectorAll('input[name="direction"], .preview-controls select')) {
  control.addEventListener("change", updatePreview);
}
window.addEventListener("message", (event) => {
  if (event.source !== preview.contentWindow || event.origin !== location.origin) return;
  if (event.data?.type === "maven-design:scene" && Object.hasOwn(sceneNames, event.data.scene)) {
    scene.value = event.data.scene;
    updateBoardMetadata();
  }
});
updatePreview();
