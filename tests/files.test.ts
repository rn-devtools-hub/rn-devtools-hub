/**
 * Files in and out of the app's sandbox: which paths are accepted, and the
 * CLI arguments. The copies themselves need a device and are exercised on
 * one (see the pull request).
 */
import { describe, it, expect } from "vitest";
// @ts-expect-error - plain ESM module, no types
import { requireAppPath } from "../server/native.mjs";
// @ts-expect-error - plain ESM module, no types
import { parseFileArgs } from "../src/cli/files.mjs";

describe("requireAppPath", () => {
  it("accepts paths inside the app's data directory", () => {
    expect(requireAppPath("files/models/encoder.onnx")).toBe("files/models/encoder.onnx");
    expect(requireAppPath("./databases/bank.db")).toBe("databases/bank.db");
  });

  it("refuses anything that leaves it or that the device shell would reinterpret", () => {
    for (const bad of ["/data/local/tmp/x", "../other.app/files/x", "files/../../x", "files//x", "files/$(id)", "files/a'b", "files/a b", ""]) {
      expect(() => requireAppPath(bad)).toThrow(/relative to the app's data directory/);
    }
  });
});

describe("parseFileArgs", () => {
  it("reads a source, a destination and the app", () => {
    expect(parseFileArgs(["model.onnx", "files/models/model.onnx", "--app", "ht.example.app", "--md5", "0123456789abcdef0123456789abcdef"]))
      .toMatchObject({ source: "model.onnx", dest: "files/models/model.onnx", appId: "ht.example.app", md5: "0123456789abcdef0123456789abcdef" });
  });

  it("needs both paths and the app id", () => {
    expect(() => parseFileArgs(["model.onnx", "--app", "x.y"])).toThrow(/source and a destination/);
    expect(() => parseFileArgs(["a", "b"])).toThrow(/--app/);
  });
});
