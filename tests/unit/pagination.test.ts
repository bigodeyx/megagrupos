import { describe, expect, it } from "vitest";
import { pageWindow } from "@/components/pagination";

describe("numbered pagination", () => {
  it("shows the ends and the neighbours, with gaps", () => {
    expect(pageWindow(1, 3)).toEqual([1, 2, 3]);
    expect(pageWindow(10, 31)).toEqual([1, 0, 9, 10, 11, 0, 31]);
    expect(pageWindow(31, 31)).toEqual([1, 0, 30, 31]);
  });
});
