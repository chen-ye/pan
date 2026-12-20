export function canMoveToUpload(relPath: string): boolean {
  const segments = relPath.split("/");
  if (
    !relPath ||
    relPath.startsWith("/") ||
    relPath.includes("\\") ||
    segments.some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    return false;
  }
  if (segments.length < 2) {
    return false;
  }
  const topDir = segments[0];
  return topDir.startsWith("NVR-") && topDir.length > 4 && topDir !== "NVR-upload";
}
