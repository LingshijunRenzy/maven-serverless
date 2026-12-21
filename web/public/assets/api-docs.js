const HTTP_METHODS = ["get", "head", "post", "put", "patch", "delete", "options", "trace"];
const TAG_ORDER = ["System", "Management API", "Maven"];

function createElement(tagName, className, text) {
  const element = document.createElement(tagName);
  if (className) {
    element.className = className;
  }
  if (text !== undefined) {
    element.textContent = text;
  }
  return element;
}

function resolveReference(document, value) {
  let current = value;
  const seen = new Set();
  while (current && typeof current === "object" && typeof current.$ref === "string") {
    const reference = current.$ref;
    if (!reference.startsWith("#/") || seen.has(reference)) {
      return current;
    }
    seen.add(reference);
    let resolved = document;
    for (const segment of reference.slice(2).split("/")) {
      resolved = resolved && typeof resolved === "object" ? resolved[segment] : undefined;
    }
    if (resolved === undefined) {
      return current;
    }
    current = resolved;
  }
  return current;
}

function appendParagraphs(container, text) {
  for (const paragraph of String(text).split(/\n{2,}/u)) {
    const trimmed = paragraph.trim();
    if (trimmed !== "") {
      container.append(createElement("p", "api-docs-paragraph", trimmed));
    }
  }
}

function schemaTypeLabel(document, schema) {
  const resolved = resolveReference(document, schema);
  if (!resolved || typeof resolved !== "object") {
    return "";
  }
  if (typeof resolved.$ref === "string") {
    return resolved.$ref.split("/").at(-1) ?? resolved.$ref;
  }
  if (resolved.const !== undefined) {
    return JSON.stringify(resolved.const);
  }
  if (Array.isArray(resolved.enum)) {
    return resolved.enum.map((value) => JSON.stringify(value)).join(" | ");
  }
  if (Array.isArray(resolved.oneOf)) {
    return resolved.oneOf.map((option) => schemaTypeLabel(document, option)).join(" | ");
  }
  if (Array.isArray(resolved.allOf)) {
    return resolved.allOf.map((option) => schemaTypeLabel(document, option)).join(" & ");
  }
  if (Array.isArray(resolved.type)) {
    return resolved.type.join(" | ");
  }
  if (resolved.type === "array") {
    const item = schemaTypeLabel(document, resolved.items);
    return item === "" ? "array" : `${item}[]`;
  }
  return typeof resolved.type === "string" ? resolved.type : "value";
}

function schemaSummary(document, schema, depth = 0) {
  const resolved = resolveReference(document, schema);
  if (!resolved || typeof resolved !== "object" || depth > 2) {
    return "";
  }
  const description = typeof resolved.description === "string" ? resolved.description : "";
  const type = schemaTypeLabel(document, resolved);
  const parts = [type, description].filter((part) => part !== "");
  if (
    resolved.type === "object" &&
    resolved.properties &&
    typeof resolved.properties === "object"
  ) {
    const required = new Set(Array.isArray(resolved.required) ? resolved.required : []);
    const fields = Object.entries(resolved.properties).map(([name, property]) => {
      const marker = required.has(name) ? "*" : "";
      return `${name}${marker}: ${schemaTypeLabel(document, property)}`;
    });
    if (fields.length > 0) {
      parts.push(`{ ${fields.join("; ")} }`);
    }
  }
  return parts.join(" — ");
}

function renderParameters(document, container, operation) {
  const parameters = Array.isArray(operation.parameters) ? operation.parameters : [];
  if (parameters.length === 0) {
    return;
  }
  container.append(createElement("h4", "api-docs-subheading", "Parameters"));
  const wrapper = createElement("div", "api-docs-table-wrapper");
  const table = createElement("table", "api-docs-table");
  const head = document.createElement("thead");
  const headRow = document.createElement("tr");
  for (const label of ["Name", "In", "Required", "Description"]) {
    const cell = createElement("th", undefined, label);
    cell.scope = "col";
    headRow.append(cell);
  }
  head.append(headRow);
  const body = document.createElement("tbody");
  for (const rawParameter of parameters) {
    const parameter = resolveReference(document, rawParameter);
    if (!parameter) {
      continue;
    }
    const row = document.createElement("tr");
    const name = createElement("td");
    name.append(createElement("code", undefined, parameter.name ?? ""));
    const location = createElement("td", undefined, parameter.in ?? "");
    const required = createElement("td", undefined, parameter.required === true ? "Yes" : "No");
    const description = createElement("td");
    const parameterSchema = resolveReference(document, parameter.schema);
    const type =
      parameterSchema && typeof parameterSchema.type === "string"
        ? `${parameterSchema.type}: `
        : "";
    description.textContent = `${type}${parameter.description ?? ""}`;
    row.append(name, location, required, description);
    body.append(row);
  }
  table.append(head, body);
  wrapper.append(table);
  container.append(wrapper);
}

function renderRequestBody(document, container, operation) {
  if (!operation.requestBody) {
    return;
  }
  const requestBody = resolveReference(document, operation.requestBody);
  if (!requestBody) {
    return;
  }
  container.append(createElement("h4", "api-docs-subheading", "Request body"));
  if (typeof requestBody.description === "string" && requestBody.description !== "") {
    container.append(createElement("p", "api-docs-paragraph", requestBody.description));
  }
  if (!requestBody.content || typeof requestBody.content !== "object") {
    return;
  }
  for (const [mediaType, contentEntry] of Object.entries(requestBody.content)) {
    const resolvedEntry = contentEntry && typeof contentEntry === "object" ? contentEntry : {};
    const schema = resolveReference(document, resolvedEntry.schema);
    const block = createElement("div", "api-docs-schema");
    const heading = createElement("code", "api-docs-media-type", mediaType);
    block.append(heading);
    const summary = schemaSummary(document, schema);
    if (summary !== "") {
      block.append(createElement("p", "api-docs-schema-summary", summary));
    }
    if (schema && schema.type === "object" && schema.properties) {
      const required = new Set(Array.isArray(schema.required) ? schema.required : []);
      const list = createElement("ul", "api-docs-schema-properties");
      for (const [name, property] of Object.entries(schema.properties)) {
        const propertySchema = resolveReference(document, property);
        const item = createElement("li", "api-docs-schema-property");
        const marker = required.has(name) ? "required" : "optional";
        item.append(createElement("code", "api-docs-property-name", name));
        item.append(
          createElement(
            "span",
            "api-docs-property-meta",
            ` (${marker}) ${schemaTypeLabel(document, propertySchema)}`,
          ),
        );
        if (propertySchema && typeof propertySchema.description === "string") {
          item.append(
            createElement(
              "span",
              "api-docs-property-description",
              ` — ${propertySchema.description}`,
            ),
          );
        }
        list.append(item);
      }
      block.append(list);
    }
    container.append(block);
  }
}

function renderResponses(document, container, operation) {
  const responses = operation.responses;
  if (!responses || typeof responses !== "object") {
    return;
  }
  container.append(createElement("h4", "api-docs-subheading", "Responses"));
  const list = createElement("ul", "api-docs-response-list");
  for (const [status, rawResponse] of Object.entries(responses)) {
    const response = resolveReference(document, rawResponse) ?? {};
    const item = createElement("li", "api-docs-response");
    const heading = createElement("div", "api-docs-response-heading");
    heading.append(createElement("span", "api-docs-status", status));
    heading.append(
      createElement("span", "api-docs-response-description", response.description ?? ""),
    );
    item.append(heading);
    if (response.content && typeof response.content === "object") {
      const mediaTypes = Object.keys(response.content);
      if (mediaTypes.length > 0) {
        item.append(createElement("p", "api-docs-response-media", mediaTypes.join(", ")));
      }
    }
    list.append(item);
  }
  container.append(list);
}

function renderAuthentication(operation) {
  const security = Array.isArray(operation.security) ? operation.security : [];
  if (security.length === 0) {
    return "No authentication is declared.";
  }
  const options = security.map((requirement) => {
    const names = Object.keys(requirement);
    return names.length === 0 ? "anonymous" : names.join(" + ");
  });
  return `Authentication: ${options.join(" or ")}.`;
}

function renderOperation(document, path, method, operation, idSuffix) {
  const details = createElement("details", "api-docs-operation");
  const summary = createElement("summary", "api-docs-operation-summary");
  summary.append(
    createElement("span", `api-docs-method api-docs-method-${method}`, method.toUpperCase()),
  );
  summary.append(createElement("code", "api-docs-operation-path", path));
  summary.append(
    createElement(
      "span",
      "api-docs-operation-name",
      operation.summary ?? operation.operationId ?? "",
    ),
  );
  details.id = `operation-${method}-${idSuffix}`;
  details.append(summary);

  const body = createElement("div", "api-docs-operation-body");
  if (typeof operation.description === "string" && operation.description !== "") {
    appendParagraphs(body, operation.description);
  }
  const auth = createElement(
    "p",
    "api-docs-auth",
    `${renderAuthentication(operation)} ${operation.security && operation.security.length > 0 ? "See security schemes below for header, cookie, Origin, and CSRF requirements." : ""}`.trim(),
  );
  body.append(auth);
  renderParameters(document, body, operation);
  renderRequestBody(document, body, operation);
  renderResponses(document, body, operation);
  details.append(body);
  return details;
}

function slugify(value) {
  return String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-|-$/gu, "");
}

function renderSecuritySchemes(document, container) {
  const schemes = document.components?.securitySchemes;
  if (!schemes || typeof schemes !== "object") {
    return;
  }
  const section = createElement("section", "api-docs-section");
  const heading = createElement("h2", "api-docs-tag-heading", "Security schemes");
  section.append(heading);
  const list = createElement("ul", "api-docs-scheme-list");
  for (const [name, scheme] of Object.entries(schemes)) {
    const item = createElement("li", "api-docs-scheme");
    item.append(createElement("code", "api-docs-scheme-name", name));
    const details = [
      scheme.type,
      scheme.scheme,
      scheme.bearerFormat,
      scheme.in ? `${scheme.in}: ${scheme.name}` : "",
    ].filter((part) => typeof part === "string" && part !== "");
    item.append(createElement("span", "api-docs-scheme-meta", ` (${details.join("; ")})`));
    if (typeof scheme.description === "string" && scheme.description !== "") {
      item.append(createElement("p", "api-docs-paragraph", scheme.description));
    }
    list.append(item);
  }
  section.append(list);
  container.append(section);
}

function renderDocument(document, root) {
  root.replaceChildren();
  if (typeof document.openapi !== "string") {
    throw new Error("Response is not an OpenAPI document");
  }

  const overview = createElement("details", "api-docs-overview");
  overview.append(
    createElement(
      "summary",
      "api-docs-overview-summary",
      "Overview: authentication, errors, pagination, and Maven behavior",
    ),
  );
  const overviewBody = createElement("div", "api-docs-overview-body");
  if (document.info && typeof document.info.description === "string") {
    appendParagraphs(overviewBody, document.info.description);
  }
  overview.append(overviewBody);
  root.append(overview);

  const groups = new Map();
  for (const tag of TAG_ORDER) {
    groups.set(tag, []);
  }
  for (const [path, rawPathItem] of Object.entries(document.paths || {})) {
    const pathItem = rawPathItem && typeof rawPathItem === "object" ? rawPathItem : {};
    for (const method of HTTP_METHODS) {
      const operation = pathItem[method];
      if (!operation || typeof operation !== "object") {
        continue;
      }
      const tags =
        Array.isArray(operation.tags) && operation.tags.length > 0 ? operation.tags : ["System"];
      for (const tag of tags) {
        if (!groups.has(tag)) {
          groups.set(tag, []);
        }
        groups.get(tag).push({ path, method, operation });
      }
    }
  }

  const tagDescriptions = new Map(
    Array.isArray(document.tags)
      ? document.tags
          .filter((tag) => tag && typeof tag.name === "string")
          .map((tag) => [tag.name, typeof tag.description === "string" ? tag.description : ""])
      : [],
  );

  let counter = 0;
  for (const [tag, operations] of groups) {
    if (operations.length === 0) {
      continue;
    }
    counter += 1;
    const section = createElement("section", "api-docs-section");
    section.setAttribute("aria-labelledby", `api-docs-tag-${slugify(tag)}`);
    const heading = createElement("h2", "api-docs-tag-heading", tag);
    heading.id = `api-docs-tag-${slugify(tag)}`;
    section.append(heading);
    const description = tagDescriptions.get(tag);
    if (description) {
      section.append(createElement("p", "api-docs-tag-description", description));
    }
    const operationList = createElement("div", "api-docs-operations");
    for (const entry of operations) {
      operationList.append(
        renderOperation(
          document,
          entry.path,
          entry.method,
          entry.operation,
          `${counter}-${operationList.childElementCount + 1}`,
        ),
      );
    }
    section.append(operationList);
    root.append(section);
  }

  renderSecuritySchemes(document, root);
}

async function initialize() {
  const root = document.getElementById("api-docs-app");
  if (!root) {
    return;
  }
  const openapiUrl = root.dataset.openapiUrl || "/openapi.json";
  try {
    const response = await fetch(openapiUrl, {
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    if (!response.ok) {
      throw new Error(`Specification request returned HTTP ${response.status}`);
    }
    const document = await response.json();
    renderDocument(document, root);
  } catch (error) {
    root.replaceChildren();
    const message = error instanceof Error ? error.message : "Unknown error";
    const notice = createElement(
      "p",
      "api-docs-error",
      `Could not render the API documentation: ${message}. The raw document is available at /openapi.json.`,
    );
    root.append(notice);
  }
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", () => {
    void initialize();
  });
} else {
  void initialize();
}
