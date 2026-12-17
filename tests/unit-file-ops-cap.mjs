// Fleet-issue #125: compaction file lists were uncapped and re-added every compaction, so a long-lived
// desk's summary reached ~5,600 paths (~438K characters) and it recompacted every 1–2 minutes.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FILE_LIST_CAP, carryFileOps, fileOperations } from "../src/fork-summary.ts";

const ops = (read = [], edited = [], written = []) => ({ read: new Set(read), edited: new Set(edited), written: new Set(written) });
const paths = (prefix, n) => Array.from({ length: n }, (_, i) => `/${prefix}/${String(i).padStart(5, "0")}.ts`);

describe("compaction file lists", () => {
	it("cap a desk-sized history at FILE_LIST_CAP each and stay small", () => {
		const fileOps = ops(paths("now-read", 10), paths("now-edit", 10));
		const omitted = carryFileOps(fileOps, { readFiles: paths("old-read", 893), modifiedFiles: paths("old-edit", 4678) });
		const files = fileOperations(fileOps, omitted);
		assert.equal(files.readFiles.length, FILE_LIST_CAP);
		assert.equal(files.modifiedFiles.length, FILE_LIST_CAP);
		assert.deepEqual(omitted, { omittedRead: 903 - FILE_LIST_CAP, omittedModified: 4688 - FILE_LIST_CAP });
		assert.ok(files.suffix.length < 40_000, `suffix ${files.suffix.length} chars`);
		assert.match(files.suffix, /\(4488 older files not listed\)\n<\/modified-files>/);
	});

	it("keep the files from the span being summarized, newest first, ahead of the previous lists", () => {
		const fileOps = ops(["/a.ts", "/b.ts"], ["/x.ts", "/y.ts"]);
		carryFileOps(fileOps, { readFiles: ["/old.ts"], modifiedFiles: ["/older.ts"] });
		const files = fileOperations(fileOps);
		assert.deepEqual(files.readFiles, ["/b.ts", "/a.ts", "/old.ts"]);
		assert.deepEqual(files.modifiedFiles, ["/y.ts", "/x.ts", "/older.ts"]);
	});

	it("drop the oldest across repeated compactions, so the lists never regrow", () => {
		let prior;
		for (let round = 0; round < 30; round++) {
			const fileOps = ops(paths(`r${round}-read`, 50), paths(`r${round}-edit`, 50));
			carryFileOps(fileOps, prior);
			const files = fileOperations(fileOps);
			assert.ok(files.readFiles.length <= FILE_LIST_CAP && files.modifiedFiles.length <= FILE_LIST_CAP);
			prior = { readFiles: files.readFiles, modifiedFiles: files.modifiedFiles };
		}
		assert.ok(prior.modifiedFiles.every((file) => /^\/r(29|28|27|26)-edit\//.test(file)), "only the last four rounds survive");
	});

	it("list a file both read and modified only as modified, and show each list sorted", () => {
		const fileOps = ops(["/z.ts", "/both.ts"], ["/both.ts"], ["/w.ts"]);
		const files = fileOperations(fileOps, carryFileOps(fileOps));
		assert.deepEqual(files.readFiles, ["/z.ts"]);
		assert.match(files.suffix, /<modified-files>\n\/both\.ts\n\/w\.ts\n<\/modified-files>/);
	});
});
