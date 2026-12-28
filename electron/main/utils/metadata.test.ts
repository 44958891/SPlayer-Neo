import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { artistNames, parseArtists } from "./metadata";

describe("parseArtists 歌手拆分", () => {
  it("常见分隔符正常拆分", () => {
    assert.deepEqual(artistNames(parseArtists("周杰伦/林俊杰")), ["周杰伦", "林俊杰"]);
    assert.deepEqual(artistNames(parseArtists("A & B、C，D&E")), ["A", "B", "C", "D", "E"]);
  });

  it("独立成词的 feat/ft 触发拆分", () => {
    assert.deepEqual(artistNames(parseArtists("A feat. B")), ["A", "B"]);
    assert.deepEqual(artistNames(parseArtists("A ft B")), ["A", "B"]);
  });

  it("名字内嵌 ft 不误拆", () => {
    assert.deepEqual(artistNames(parseArtists("Daft Punk")), ["Daft Punk"]);
    assert.deepEqual(artistNames(parseArtists("Left ft. Alive")), ["Left", "Alive"]);
    assert.deepEqual(artistNames(parseArtists("FTIsland")), ["FTIsland"]);
  });
});
