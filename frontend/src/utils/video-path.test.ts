import { assertEquals } from "@std/assert";
import { canMoveToUpload } from "./video-path.ts";

Deno.test("canMoveToUpload allows valid non-upload NVR-* video paths", () => {
  assertEquals(
    canMoveToUpload("NVR-unknown/Backyard/2026/06/13/Backyard_00_20260613140906.mp4"),
    true,
  );
  assertEquals(canMoveToUpload("NVR-blank/clip.mp4"), true);
  assertEquals(canMoveToUpload("NVR-unprocessed/Front/clip.mp4"), true);
  assertEquals(canMoveToUpload("NVR-detected/Front/clip.mp4"), true);
});

Deno.test("canMoveToUpload rejects NVR-upload, non-NVR, root, and unsafe paths", () => {
  assertEquals(canMoveToUpload("NVR-upload/Backyard/clip.mp4"), false);
  assertEquals(canMoveToUpload("NVR-/clip.mp4"), false);
  assertEquals(canMoveToUpload("other/clip.mp4"), false);
  assertEquals(canMoveToUpload("clip.mp4"), false);
  assertEquals(canMoveToUpload("/NVR-unknown/clip.mp4"), false);
  assertEquals(canMoveToUpload("NVR-unknown/../NVR-upload/clip.mp4"), false);
  assertEquals(canMoveToUpload("NVR-unknown/./clip.mp4"), false);
  assertEquals(canMoveToUpload("NVR-unknown//clip.mp4"), false);
  assertEquals(canMoveToUpload("NVR-unknown\\clip.mp4"), false);
  assertEquals(canMoveToUpload(""), false);
});
