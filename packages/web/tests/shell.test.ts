import { expect, test } from "bun:test";

const read = (path: string) => Bun.file(`${import.meta.dir}/../src/${path}`).text();

test("the sidebar's drawer closes itself at the width where the stylesheet stops making it a drawer", async () => {
  const wide = /const WIDE = "\(min-width: (\d+)rem\)"/.exec(await read("ui/Shell.tsx"))?.[1];
  expect(wide).toBeDefined();
  const css = await read("styles.css");
  const widths = [...css.matchAll(/@media \((min|max)-width: ([\d.]+)rem\)/g)].map((m) => `${m[1]} ${m[2]}`);
  expect(new Set(widths)).toEqual(new Set([`min ${wide}`, `max ${Number(wide) - 0.01}`]));
});
