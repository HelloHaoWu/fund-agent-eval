import { readFileSync } from "node:fs";

export function readJson(path: string): unknown {
  const source = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  try {
    return JSON.parse(source, (_, value: unknown) => {
      if (typeof value === "number" && !Number.isFinite(value)) {
        throw new Error("数值超出 JSON 可保留的有限范围");
      }
      return value;
    });
  } catch (error) {
    throw new Error(`无法解析 JSON ${path} · ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function readPointer(root: unknown, pointer: string): unknown {
  const path = pointer.startsWith("#") ? decodeURIComponent(pointer.slice(1)) : pointer;
  if (path === "") return root;
  if (!path.startsWith("/")) throw new Error(`无效 JSON Pointer ${pointer}`);
  let value = root;
  for (const segment of path.slice(1).split("/")) {
    if (/~(?:[^01]|$)/.test(segment)) throw new Error(`无效 JSON Pointer ${pointer}`);
    const key = segment.replaceAll("~1", "/").replaceAll("~0", "~");
    if (!value || typeof value !== "object" ||
        (Array.isArray(value) && !/^(0|[1-9][0-9]*)$/.test(key)) ||
        !Object.hasOwn(value, key)) {
      throw new Error(`找不到 JSON Pointer ${pointer}`);
    }
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}
