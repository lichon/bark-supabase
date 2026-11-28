import { assertEquals, assertRejects } from "./asserts.ts";
import { readZipEntry, ZipError } from "../_shared/zip.ts";
import {
  DEFLATE_DEVICE_INFO_ZIP,
  SIGNED_INFO_PAYLOAD,
  STORED_DEVICE_INFO_ZIP,
} from "./fixtures.ts";

function fromBase64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (character) => character.charCodeAt(0));
}

Deno.test("readZipEntry inflates a deflate entry and ignores its siblings", async () => {
  const entry = await readZipEntry(fromBase64(DEFLATE_DEVICE_INFO_ZIP), "device-info.json");
  assertEquals(entry === null, false);
  assertEquals(JSON.parse(new TextDecoder().decode(entry as Uint8Array)), SIGNED_INFO_PAYLOAD);
});

Deno.test("readZipEntry reads a stored entry", async () => {
  const entry = await readZipEntry(fromBase64(STORED_DEVICE_INFO_ZIP), "device-info.json");
  assertEquals(JSON.parse(new TextDecoder().decode(entry as Uint8Array)), SIGNED_INFO_PAYLOAD);
});

Deno.test("readZipEntry works when the archive starts at a byte offset", async () => {
  const zip = fromBase64(DEFLATE_DEVICE_INFO_ZIP);
  const padded = new Uint8Array(zip.byteLength + 7);
  padded.set(zip, 7);
  const entry = await readZipEntry(padded.subarray(7), "device-info.json");
  assertEquals(JSON.parse(new TextDecoder().decode(entry as Uint8Array)), SIGNED_INFO_PAYLOAD);
});

Deno.test("readZipEntry returns null for a name the archive does not contain", async () => {
  assertEquals(await readZipEntry(fromBase64(DEFLATE_DEVICE_INFO_ZIP), "other.json"), null);
});

Deno.test("readZipEntry rejects something that is not a zip", async () => {
  await assertRejects(
    () => readZipEntry(new TextEncoder().encode("not a zip archive"), "device-info.json"),
    (error) => error instanceof ZipError,
  );
});
