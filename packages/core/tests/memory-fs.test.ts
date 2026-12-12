import { describeScribeFsContract } from "./helpers/fs-contract.ts";
import { makeMemoryFs } from "./helpers/memory-fs.ts";

describeScribeFsContract("memory", async () => ({ fs: makeMemoryFs() }));
