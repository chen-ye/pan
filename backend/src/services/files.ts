import { join, relative } from "@std/path";
import { CONFIG } from "../config.ts";

export interface DirNode {
  name: string;
  path: string;
  children: DirNode[];
}

interface MutableDirNode {
  name: string;
  path: string;
  childrenMap: Map<string, MutableDirNode>;
}

function sortDirNodes(nodes: DirNode[]): void {
  nodes.sort((a, b) => a.name.localeCompare(b.name));
  for (const node of nodes) {
    if (node.children.length > 0) {
      sortDirNodes(node.children);
    }
  }
}

function finalizeDirNodes(map: Map<string, MutableDirNode>): DirNode[] {
  const result: DirNode[] = [];
  for (const entry of map.values()) {
    result.push({
      name: entry.name,
      path: entry.path,
      children: finalizeDirNodes(entry.childrenMap),
    });
  }
  sortDirNodes(result);
  return result;
}

/**
 * Builds a sorted hierarchical directory tree directly from indexed relative video paths.
 * Ignores root-level files without parent directories and avoids empty directories.
 */
export function buildDirTreeFromPaths(paths: Iterable<string>): DirNode[] {
  const rootMap = new Map<string, MutableDirNode>();

  for (const rawPath of paths) {
    const normalized = rawPath.replaceAll("\\", "/").replace(/^\/+/, "");
    const parts = normalized.split("/").filter((part) => part.length > 0);
    if (parts.length <= 1) continue;

    let currentMap = rootMap;
    let currentPrefix = "";
    // Drop the filename itself; build nodes only for directory segments
    for (let i = 0; i < parts.length - 1; i++) {
      const segment = parts[i];
      currentPrefix = currentPrefix ? `${currentPrefix}/${segment}` : segment;
      let node = currentMap.get(segment);
      if (!node) {
        node = {
          name: segment,
          path: currentPrefix,
          childrenMap: new Map<string, MutableDirNode>(),
        };
        currentMap.set(segment, node);
      }
      currentMap = node.childrenMap;
    }
  }

  return finalizeDirNodes(rootMap);
}

/**
 * Recursively builds a directory tree starting from the given path.
 * Returns an array of DirNode objects representing the directory structure.
 */
export async function getDirTree(
  currentPath: string,
  rootPath: string = CONFIG.DATA_DIR,
): Promise<DirNode[]> {
  const nodes: DirNode[] = [];

  try {
    for await (const entry of Deno.readDir(currentPath)) {
      if (entry.isDirectory) {
        const fullPath = join(currentPath, entry.name);
        const relativePath = relative(rootPath, fullPath);
        nodes.push({
          name: entry.name,
          path: relativePath,
          children: await getDirTree(fullPath, rootPath),
        });
      }
    }
  } catch {
    // Directory not readable, return empty
  }

  nodes.sort((a, b) => a.name.localeCompare(b.name));
  return nodes;
}
